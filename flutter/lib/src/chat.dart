// The client: connection machine, sync engine, outbox, receipts, presence (docs/09 §3–4; mirrors
// src/core/chat.ts).
import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'conversation.dart';
import 'models.dart';
import 'rest.dart';
import 'transport.dart';
import 'unread.dart';
import 'util.dart';

const sdkVersion = '0.2.0';
const _outboxTtl = Duration(hours: 24);

class OutboxEntry {
  final String clientMsgId;
  final String cid;
  final Json payload;
  final int createdAt;
  OutboxEntry({required this.clientMsgId, required this.cid, required this.payload, required this.createdAt});

  Json toJson() => {'clientMsgId': clientMsgId, 'cid': cid, 'payload': payload, 'createdAt': createdAt};
  factory OutboxEntry.fromJson(Json j) => OutboxEntry(
      clientMsgId: j['clientMsgId'] as String,
      cid: j['cid'] as String,
      payload: Json.from(j['payload'] as Map),
      createdAt: (j['createdAt'] as num).toInt());
}

/// After this many failed tries a message no longer holds back the ones behind it in its conversation.
const _holdAttempts = 5;

/// Pending sends keyed by clientMsgId, sent one at a time per conversation so they arrive in the order they were
/// written; persisted through [Persistence].
class Outbox {
  final ByoTalkChat _chat;
  final _entries = <String, OutboxEntry>{};
  final _failed = <String, OutboxEntry>{};
  final _waiters = <String, Completer<Message>>{};

  /// Conversations that are sending now, with a token that tells one run from the next.
  final _pumps = <String, Object>{};
  final _attempts = <String, int>{};
  final _resendTimers = <String, Timer>{};
  Future<void> _persistTail = Future.value();

  Outbox(this._chat);

  int get size => _entries.length;

  Future<Message> enqueue(OutboxEntry e) {
    _entries[e.clientMsgId] = e;
    final w = _waiters.putIfAbsent(e.clientMsgId, Completer<Message>.new);
    persist();
    _pump(e.cid);
    return w.future;
  }

  Future<Message> retry(String clientMsgId) {
    final failed = _failed.remove(clientMsgId);
    if (failed != null) {
      _entries[clientMsgId] = OutboxEntry(
          clientMsgId: clientMsgId,
          cid: failed.cid,
          payload: failed.payload,
          createdAt: DateTime.now().millisecondsSinceEpoch);
    }
    final e = _entries[clientMsgId];
    if (e == null) return Future.error(ChatException('not_found', 'Message is not in the outbox', type: 'not_found'));
    final w = _waiters.putIfAbsent(clientMsgId, Completer<Message>.new);
    _cancelResend(clientMsgId);
    persist();
    _pump(e.cid);
    return w.future;
  }

  /// A new connection: send everything now, including what was waiting for its next try.
  void flush() {
    for (final t in _resendTimers.values) {
      t.cancel();
    }
    _resendTimers.clear();
    // A run of the old connection may still be waiting for its error: this connection starts its own.
    _pumps.clear();
    for (final cid in {for (final e in _entries.values) e.cid}) {
      _pump(cid);
    }
  }

  List<OutboxEntry> _entriesOf(String cid) {
    final list = <(int, OutboxEntry)>[];
    for (final e in _entries.values) {
      if (e.cid == cid) list.add((list.length, e));
    }
    // List.sort is not stable: equal times keep the order in which they were written.
    list.sort((a, b) {
      final c = a.$2.createdAt.compareTo(b.$2.createdAt);
      return c != 0 ? c : a.$1.compareTo(b.$1);
    });
    return [for (final x in list) x.$2];
  }

  OutboxEntry? _next(String cid) {
    for (final e in _entriesOf(cid)) {
      if (!_resendTimers.containsKey(e.clientMsgId)) return e;
      if ((_attempts[e.clientMsgId] ?? 0) < _holdAttempts) return null;
    }
    return null;
  }

  Future<void> _pump(String cid) async {
    if (_pumps.containsKey(cid) || !_chat.transport.isOpen) return;
    final token = Object();
    _pumps[cid] = token;
    try {
      while (identical(_pumps[cid], token) && _chat.transport.isOpen) {
        final e = _next(cid);
        if (e == null || !await _sendOne(e)) break;
      }
    } finally {
      if (identical(_pumps[cid], token)) _pumps.remove(cid);
    }
  }

  /// False when the connection is gone or the outbox was cleared: stop until the next hello.
  Future<bool> _sendOne(OutboxEntry e) async {
    if (DateTime.now().millisecondsSinceEpoch - e.createdAt > _outboxTtl.inMilliseconds) {
      _fail(e, ChatException('expired', 'Message was not sent within 24 hours', type: 'invalid_request'));
      return true;
    }
    final Map ack;
    try {
      ack = await _chat.transport.request('message.send', e.payload) as Map;
    } catch (err) {
      final ce = ChatException.from(err);
      if (!identical(_entries[e.clientMsgId], e)) return false;
      if (ce.code == 'network') return false;
      if (ce.temporary) {
        _scheduleResend(e, ce.code == 'rate_limited' ? ce.retryAfterMs : null);
      } else {
        _fail(e, ce);
      }
      return true;
    }
    if (!identical(_entries[e.clientMsgId], e)) return false;
    final id = ack['id'] as String, seq = (ack['seq'] as num).toInt(), createdAt = ack['createdAt'] as String;
    _forget(e.clientMsgId);
    persist();
    final conv = _chat.cached(e.cid);
    conv?.messages.reconcile(e.clientMsgId, id: id, seq: seq, createdAt: createdAt);
    final msg = conv?.messages.get(id) ??
        Message(
          id: id,
          clientMsgId: e.clientMsgId,
          conversationId: e.cid,
          seq: seq,
          senderId: _chat.userId ?? '',
          text: e.payload['text'] as String?,
          replyTo: e.payload['replyTo'] as String?,
          metadata: Json.from(e.payload['metadata'] as Map? ?? const {}),
          createdAt: createdAt,
        );
    final w = _waiters.remove(e.clientMsgId);
    if (w != null && !w.isCompleted) w.complete(msg);
    return true;
  }

  void _scheduleResend(OutboxEntry e, int? afterMs) {
    final id = e.clientMsgId;
    var wait = afterMs;
    if (wait == null) {
      final n = (_attempts[id] ?? 0) + 1;
      _attempts[id] = n;
      wait = backoffDelay(n, base: 1000, cap: 30000);
    }
    _cancelResend(id);
    _resendTimers[id] = Timer(Duration(milliseconds: wait), () {
      _resendTimers.remove(id);
      _pump(e.cid);
    });
  }

  void _cancelResend(String clientMsgId) => _resendTimers.remove(clientMsgId)?.cancel();

  void _forget(String clientMsgId) {
    _entries.remove(clientMsgId);
    _attempts.remove(clientMsgId);
    _cancelResend(clientMsgId);
  }

  void _fail(OutboxEntry e, ChatException err) {
    _forget(e.clientMsgId);
    _failed[e.clientMsgId] = e; // retry() can resend it with the same clientMsgId
    persist();
    final conv = _chat.cached(e.cid);
    conv?.messages.markFailed(e.clientMsgId, err);
    final m = conv?.messages.getByClientId(e.clientMsgId);
    if (m != null) conv!.emitFailed(m);
    final w = _waiters.remove(e.clientMsgId);
    if (w != null && !w.isCompleted) w.completeError(err);
  }

  /// Shows unsent messages again in a conversation that was opened after a restart.
  void restore(Conversation conv) {
    for (final e in _entriesOf(conv.id)) {
      if (conv.messages.getByClientId(e.clientMsgId) != null) continue;
      conv.messages.addPending(Message(
        id: null,
        clientMsgId: e.clientMsgId,
        conversationId: conv.id,
        seq: null,
        senderId: _chat.userId ?? '',
        text: e.payload['text'] as String?,
        replyTo: e.payload['replyTo'] as String?,
        metadata: Json.from(e.payload['metadata'] as Map? ?? const {}),
        status: MessageStatus.sending,
        createdAt: DateTime.fromMillisecondsSinceEpoch(e.createdAt, isUtc: true).toIso8601String(),
      ));
    }
  }

  /// Sign-out or another user: nothing of this user may be sent later.
  void clear() {
    for (final t in _resendTimers.values) {
      t.cancel();
    }
    final waiters = _waiters.values.toList();
    _entries.clear();
    _failed.clear();
    _waiters.clear();
    _pumps.clear();
    _attempts.clear();
    _resendTimers.clear();
    for (final w in waiters) {
      if (w.isCompleted) continue;
      w.future.ignore(); // the app may not be waiting for this send
      w.completeError(
          ChatException('signed_out', 'Signed out before the message was sent', type: 'authentication'));
    }
  }

  Future<void> load() async {
    final user = _chat.userId;
    final String? raw;
    try {
      raw = await _chat.persistence.get(_chat.key('outbox'));
    } catch (_) {
      return; // storage problem: go on without the saved messages
    }
    if (raw == null || _chat.userId != user) return;
    try {
      for (final j in jsonDecode(raw) as List) {
        final e = OutboxEntry.fromJson(Json.from(j as Map));
        _entries.putIfAbsent(e.clientMsgId, () => e);
      }
    } catch (_) {
      // corrupt entry: ignore
    }
  }

  /// Writes run one at a time, so an older list never lands after a newer one.
  Future<void> persist() => _persistTail = _persistTail.then((_) async {
        if (_chat.userId == null) return;
        final key = _chat.key('outbox');
        if (_entries.isEmpty) {
          await _chat.persistence.delete(key);
        } else {
          await _chat.persistence.set(key, jsonEncode([for (final e in _entries.values) e.toJson()]));
        }
      }).catchError((_) {});
}

class ReceiptBatcher {
  final ByoTalkChat _chat;
  final _pending = <String, int>{};
  Timer? _timer;
  ReceiptBatcher(this._chat);

  void delivered(String cid, int seq) {
    final cur = _pending[cid];
    _pending[cid] = cur == null || seq > cur ? seq : cur;
    _timer ??= Timer(const Duration(seconds: 1), flush);
  }

  void flush() {
    _timer?.cancel();
    _timer = null;
    if (_pending.isEmpty || !_chat.transport.isOpen) return;
    final items = [
      for (final e in _pending.entries) {'cid': e.key, 'seq': e.value}
    ];
    _pending.clear();
    _chat.transport.send('delivered', {'items': items});
  }
}

/// Builds the tracker input for a `message.new` (internal).
UnreadMessageInput trackerInput(String cid, String mid, int seq, Message m) => UnreadMessageInput(
      conversationId: cid,
      id: mid,
      seq: m.seq ?? seq,
      senderId: m.senderId,
      type: m.text == null && m.attachments.isNotEmpty ? 'attachment' : 'text',
      text: m.text,
      createdAt: m.createdAt,
    );

class ByoTalkChat {
  /// `dev:<userId>`; accepted only by development environments with dev tokens enabled.
  static String devToken(String userId) => 'dev:$userId';

  final String env;
  late final RestClient rest;
  late final Transport transport;
  final Persistence persistence;
  late final Outbox outbox = Outbox(this);
  late final ReceiptBatcher receipts = ReceiptBatcher(this);
  late final Conversations conversations = Conversations._(this);
  late final PresenceApi presence = PresenceApi._(this);

  final _states = StreamController<ChatConnectionState>.broadcast();
  final _errors = StreamController<ChatException>.broadcast();
  final _convs = <String, Conversation>{};
  final _loading = <String, Future<Conversation>>{};
  final _summaries = <String, ConversationSummary>{};
  String? _syncCursor;
  final _connectWaiters = <Completer<void>>[];
  String? _userId;
  final UnreadPreviewMode _unreadPreview;
  bool _unreadWanted = false;

  /// Counts may be missing events: the next sync is a full one (set again when a full sync fails).
  bool _wantBaseline = false;

  /// Next tries of work that failed on this connection, by name.
  final _retries = <String, Timer>{};
  Future<void>? _refreshing;
  bool _refreshAgain = false;

  /// The last load of the list did not finish: the next sync loads it, even when no conversation changed.
  bool _listStale = false;

  /// Shared unread tracker (internal; use [unread] and [unreadUpdates]).
  late final UnreadTracker tracker = UnreadTracker(
    me: () => _userId,
    requestSync: scheduleBaseline,
    preview: _unreadPreview,
  );

  /// Unread counts across all conversations. Use `unread.totalUnmuted` for a badge. Starts a full sync on first use.
  UnreadState get unread {
    _wantUnread();
    return tracker.get();
  }

  /// The current unread state, then every change. Cancel the subscription to stop.
  Stream<UnreadState> unreadUpdates() {
    _wantUnread();
    late StreamController<UnreadState> c;
    void Function()? unsub;
    c = StreamController<UnreadState>(
      onListen: () {
        c.add(tracker.get());
        unsub = tracker.subscribe(c.add);
      },
      onCancel: () => unsub?.call(),
    );
    return c.stream;
  }

  void _wantUnread() {
    if (_unreadWanted) return;
    _unreadWanted = true;
    if (transport.isOpen) _syncOrRetry(full: true);
  }

  /// [token] is a user token String, or a `Future<String> Function()` that fetches one from your backend
  /// (called before the token expires and after `token_expired`). Never pass a secret key (`sk_…`).
  ByoTalkChat({
    required this.env,
    required Object token,
    String baseUrl = 'https://api.byotalk.com',
    String realtimeUrl = 'wss://rt.byotalk.com',
    Persistence? persistence,
    String sdkName = 'dart',
    http.Client? httpClient,
    SocketConnector? connector,
    UnreadPreviewMode unreadPreview = UnreadPreviewMode.sender,
  })  : persistence = persistence ?? MemoryPersistence(),
        _unreadPreview = unreadPreview {
    if (env.isEmpty) throw ChatException('invalid_request', 'env is required', type: 'invalid_request');
    if (token is String && token.startsWith('sk_')) {
      throw ChatException('invalid_request',
          'That is a secret key: it belongs on your server. Pass a user token from your token route instead',
          type: 'invalid_request');
    }
    final auth = AuthManager(token);
    rest = RestClient(baseUrl, env, auth, httpClient);
    transport =
        Transport(realtimeUrl: realtimeUrl, env: env, sdk: '$sdkName/$sdkVersion', auth: auth, connector: connector);
    if (token is String && token.startsWith('dev:')) _userId = token.substring(4);

    transport
      ..onState = _states.add
      ..onError = (e) {
        _errors.add(e);
        // `failed` is always followed by its error: connect() must report the real reason.
        if (transport.state == ChatConnectionState.failed) _rejectConnect(e);
      }
      ..onHello = _afterHello
      ..onFrame = _onFrame;
  }

  String? get userId => _userId;
  ChatConnectionState get connectionState => transport.state;

  /// disconnected → connecting → syncing → connected ↔ reconnecting; failed.
  Stream<ChatConnectionState> get connectionStates => _states.stream;

  /// Connection and server errors that are not tied to a call you made.
  Stream<ChatException> get errors => _errors.stream;

  /// Namespaced persistence key for this environment and user.
  String key(String name) => 'byotalk:$env:${_userId ?? 'anon'}:$name';

  /// Completes once connected (hello received and sync finished).
  Future<void> connect() {
    if (transport.state == ChatConnectionState.connected && transport.isOpen) return Future.value();
    final c = Completer<void>();
    _connectWaiters.add(c);
    if (transport.state == ChatConnectionState.failed) transport.state = ChatConnectionState.disconnected;
    transport.start();
    return c.future;
  }

  /// Deletes what this user left in persistence (unsent messages, sync cursor). Call on sign-out, before
  /// disconnect.
  Future<void> clearLocalData() async {
    tracker.clear();
    outbox.clear();
    _syncCursor = null;
    final keys = [key('outbox'), key('cursor')];
    await outbox.persist(); // after any write that is still running
    await Future.wait(keys.map(persistence.delete));
  }

  /// Closes the socket (code 1000); call [connect] again to come back (e.g. on app resume). A [connect] that is
  /// still waiting completes with the error code `disconnected`.
  Future<void> disconnect() async {
    receipts.flush();
    tracker.markStale();
    _cancelRetries();
    transport.stop();
    for (final w in _connectWaiters) {
      w.future.ignore(); // the app may not be waiting for connect()
    }
    _rejectConnect(
        ChatException('disconnected', 'disconnect() was called before the connection was ready', type: 'network'));
  }

  void _rejectConnect(ChatException e) {
    for (final w in _connectWaiters) {
      if (!w.isCompleted) w.completeError(e);
    }
    _connectWaiters.clear();
  }

  void _resolveConnect() {
    for (final w in _connectWaiters) {
      if (!w.isCompleted) w.complete();
    }
    _connectWaiters.clear();
  }

  // ------------------------------------------------------------------ sync after hello (docs/08 §7.2)

  Future<void> _afterHello() async {
    final hello = transport.hello;
    if (hello == null) return;
    bool current() => _sameConnection(hello);
    _cancelRetries();
    final helloUser = hello['userId'] as String;
    final firstUser = _userId != helloUser;
    if (_userId != null && firstUser) {
      // Another user on the same client: nothing of the previous user may stay visible or be sent.
      tracker.clear();
      _wantBaseline = true;
      _syncCursor = null;
      outbox.clear();
      for (final c in _convs.values) {
        c.close();
      }
      _convs.clear();
      _loading.clear();
      _summaries.clear();
      _notifySummaries();
    }
    _userId = helloUser;
    if (firstUser || _syncCursor == null) {
      String? saved;
      try {
        saved = await persistence.get(key('cursor'));
      } catch (_) {
        // storage problem: a full sync instead
      }
      if (!current()) return;
      _syncCursor = saved;
      await outbox.load();
      if (!current()) return;
      _convs.values.forEach(outbox.restore);
    }
    transport.setState(ChatConnectionState.syncing);
    outbox.flush();
    await Future.wait([_syncOrRetry(full: _unreadWanted), if (_presenceWatchers.isNotEmpty) _rewatchPresence()]);
    // A newer connection has its own hello, sync and result.
    if (!current()) return;
    transport.setState(ChatConnectionState.connected);
    _resolveConnect();
  }

  bool _sameConnection(Json? hello) => hello != null && transport.isOpen && identical(transport.hello, hello);

  void _cancelRetries() {
    for (final t in _retries.values) {
      t.cancel();
    }
    _retries.clear();
  }

  /// Tries [fn] again later on the same connection; after a reconnect the next hello does this work.
  void _retryLater(String name, int attempt, Json? hello, Object err, void Function() fn) {
    if (err is ChatException && !err.temporary) return;
    if (!_sameConnection(hello)) return;
    _retries.remove(name)?.cancel();
    _retries[name] = Timer(Duration(milliseconds: backoffDelay(attempt, base: 2000, cap: 60000)), () {
      _retries.remove(name);
      if (_sameConnection(hello)) fn();
    });
  }

  /// Never completes with an error: a failed sync is reported once and tried again.
  Future<void> _syncOrRetry({bool full = false, int attempt = 0}) async {
    final hello = transport.hello;
    try {
      await _runSync(full: full);
      _retries.remove('sync')?.cancel();
    } catch (e) {
      if (attempt == 0 && _sameConnection(hello)) _errors.add(ChatException.from(e));
      _retryLater('sync', attempt, hello, e, () => _syncOrRetry(full: full, attempt: attempt + 1));
    }
  }

  Future<void> _refreshOrRetry({int attempt = 0, bool report = false}) async {
    final hello = transport.hello;
    try {
      await _refreshSummaries();
      _retries.remove('summaries')?.cancel();
    } catch (e) {
      if (report) _errors.add(ChatException.from(e));
      _retryLater('summaries', attempt, hello, e, () => _refreshOrRetry(attempt: attempt + 1));
    }
  }

  Future<void> _resyncOrRetry(Conversation conv, [int attempt = 0]) async {
    final hello = transport.hello;
    try {
      await conv.resync();
    } catch (e) {
      _retryLater('live:${conv.id}', attempt, hello, e, () {
        if (identical(_convs[conv.id], conv)) _resyncOrRetry(conv, attempt + 1);
      });
    }
  }

  /// Counts may be missing events (a conversation resync jumped ahead): ask for a full sync (internal).
  void scheduleBaseline() {
    _wantBaseline = true;
    if (!transport.isOpen) return; // the next hello's sync is the full one
    _syncOrRetry();
  }

  Future<void> _syncTail = Future.value();

  /// Syncs run one at a time so an older reply never lands after a newer one.
  Future<void> _runSync({bool full = false}) {
    final run = _syncTail.then((_) => _doSync(full: full));
    _syncTail = run.catchError((_) {});
    return run;
  }

  Future<void> _doSync({required bool full}) async {
    full = full || _wantBaseline;
    _wantBaseline = false;
    final user = _userId;
    // Conversations opened while the request runs are not in the reply: they are not gone.
    final known = {..._convs.keys, ..._summaries.keys};
    final Map r;
    try {
      r = await transport.request('sync', {'cursor': full ? null : _syncCursor},
          timeout: const Duration(seconds: 10)) as Map;
    } catch (_) {
      if (full) _wantBaseline = true;
      rethrow;
    }
    if (_userId != user) return; // another user signed in: this reply is not theirs
    final fullReload = r['fullReload'] == true;
    final convs = [for (final c in r['conversations'] as List) Json.from(c as Map)];
    final rows = [
      for (final c in convs)
        UnreadSyncRow(
          id: c['id'] as String,
          lastSeq: (c['lastSeq'] as num).toInt(),
          unreadCount: (c['unreadCount'] as num?)?.toInt() ?? 0,
          lastReadSeq: (c['lastReadSeq'] as num?)?.toInt(),
          muted: c['muted'] as bool?,
        )
    ];
    if (fullReload || full) {
      tracker.fullReload(rows);
    } else {
      rows.forEach(tracker.syncRow);
    }
    var stale = fullReload || _listStale;
    for (final c in convs) {
      final s = _summaries[c['id']];
      final lastSeq = (c['lastSeq'] as num).toInt();
      if (s == null || lastSeq > s.lastSeq) stale = true;
      if (s == null) continue;
      s.unreadCount = (c['unreadCount'] as num?)?.toInt() ?? 0;
      // With a listener the refresh below brings the new lastSeq together with its last message.
      if (!_summaryCtl.hasListener && lastSeq > s.lastSeq) s.lastSeq = lastSeq;
    }
    final gone = {for (final id in r['removed'] as List? ?? const []) id as String};
    if (fullReload) {
      final listed = {for (final c in convs) c['id']};
      for (final id in known) {
        // A watched livestream is never in the list of the user's conversations.
        if (!listed.contains(id) && (_convs[id]?.type ?? _summaries[id]?.type) != 'livestream') gone.add(id);
      }
    }
    for (final id in gone) {
      _summaries.remove(id);
      tracker.removed(id);
      _convs[id]?.markRemoved();
    }
    final behind = <Conversation>{
      for (final c in convs)
        if (_convs[c['id']] case final conv? when (c['lastSeq'] as num).toInt() > conv.lastSeq) conv,
      ..._convs.values.where((c) => c.behind),
    };
    for (final conv in behind) {
      await conv.catchUp().catchError((_) {});
    }
    if (_userId != user) return;
    if (stale && _summaryCtl.hasListener) {
      _refreshOrRetry(); // not part of the sync: a slow list must not hold back connect()
    } else {
      _notifySummaries();
    }
    _syncCursor = r['cursor'] as String?;
    if (_syncCursor != null) {
      try {
        await persistence.set(key('cursor'), _syncCursor!);
      } catch (_) {
        // storage problem: the next start syncs from an older point
      }
    }
  }

  // ------------------------------------------------------------------ incoming frames

  void _onFrame(Frame f) {
    final d = f['d'] is Map ? Json.from(f['d'] as Map) : <String, dynamic>{};
    switch (f['t']) {
      case 'event':
        final cid = f['cid'] as String?, seq = (f['seq'] as num?)?.toInt(), e = f['e'] as String?;
        if (cid == null || seq == null || e == null) return;
        final conv = _convs[cid];
        conv?.applyEvent(seq, e, d);
        // An opened conversation feeds the tracker itself, in seq order after any catch-up.
        _feedTracker(e, cid, seq, d, opened: conv != null);
        _updateSummary(e, cid, seq, d);
        if (e == 'conversation.created' && conv == null) _notifySummaries();
      case 'receipt':
        if (d['userId'] == _userId && d['lastReadSeq'] is num && d['cid'] is String) {
          tracker.ownRead(d['cid'] as String, (d['lastReadSeq'] as num).toInt());
        }
        _convs[d['cid']]?.onReceipt(d);
      case 'typing':
        _convs[d['cid']]?.onTyping(d['userId'] as String, d['state'] as String);
      case 'presence':
        final p = Presence.fromJson(d);
        for (final w in _presenceWatchers) {
          if (w.userIds.contains(p.userId)) w.controller.add(p);
        }
      case 'resync_required':
        final conv = _convs[d['cid']];
        if (conv != null) _resyncOrRetry(conv);
      case 'resync_hint':
        _syncOrRetry();
    }
  }

  void _feedTracker(String e, String cid, int seq, Json d, {required bool opened}) {
    switch (e) {
      case 'message.new':
        if (opened || d['message'] is! Map) return;
        final m = Message.fromJson(Json.from(d['message'] as Map));
        final mid = m.id;
        if (mid == null) return;
        tracker.message(trackerInput(cid, mid, seq, m));
      case 'message.deleted':
        if (opened || d['id'] is! String) return;
        final s = (d['seq'] as num?)?.toInt();
        if (s != null) tracker.deleted(cid, s);
      case 'member.removed':
        if (d['userId'] == _userId) tracker.removed(cid);
    }
  }

  void _updateSummary(String e, String cid, int seq, Json d) {
    if (e == 'member.removed' && d['userId'] == _userId) {
      _summaries.remove(cid);
      if (_refreshing != null) _refreshAgain = true; // the list being loaded may still have it
      return _notifySummaries();
    }
    final s = _summaries[cid];
    if (s == null) {
      if (e == 'conversation.created' || e == 'message.new') _refreshOrRetry();
      return;
    }
    final newer = seq > s.lastSeq;
    if (newer) s.lastSeq = seq;
    final last = s.lastMessage;
    switch (e) {
      case 'message.new' when newer && d['message'] is Map:
        final m = Message.fromJson(Json.from(d['message'] as Map));
        s.lastMessage = m;
        s.lastActivityAt = m.createdAt;
        if (m.senderId != _userId && s.unreadCount < 99) s.unreadCount++;
      case 'message.updated' when last != null && d['message'] is Map && (d['message'] as Map)['id'] == last.id:
        s.lastMessage = Message.fromJson(Json.from(d['message'] as Map));
      case 'message.deleted' when last != null && d['id'] == last.id:
        s.lastMessage = last.copyWith(
            text: null, attachments: const [], metadata: const {}, deletedAt: d['deletedAt'] as String?);
      case 'conversation.updated':
        final changes = d['changes'] as Map? ?? const {};
        if (changes.containsKey('name')) s.name = changes['name'] as String?;
        if (changes.containsKey('metadata')) s.metadata = Json.from(changes['metadata'] as Map? ?? const {});
    }
    _notifySummaries();
  }

  /// Internal: the user read a conversation up to [seq]; clears its badge in `conversations.watch()`.
  void noteRead(String cid, int seq) {
    final s = _summaries[cid];
    if (s == null) return;
    if (seq >= s.lastSeq) s.unreadCount = 0;
    if (seq > s.lastReadSeq) s.lastReadSeq = seq;
    _notifySummaries();
  }

  late final _summaryCtl = StreamController<List<ConversationSummary>>.broadcast(
    onListen: () => _refreshOrRetry(report: true),
  );

  void _notifySummaries() {
    if (!_summaryCtl.hasListener) return;
    _summaryCtl.add(_summaries.values.toList()..sort((a, b) => b.lastActivityAt.compareTo(a.lastActivityAt)));
  }

  /// Loads the list again. One load at a time: a request during a load makes it load once more.
  Future<void> _refreshSummaries() {
    if (!_summaryCtl.hasListener) return Future.value();
    final running = _refreshing;
    if (running != null) {
      _refreshAgain = true;
      return running;
    }
    return _refreshing = () async {
      await null; // so that `_refreshing` is set before anything can end this run
      try {
        do {
          _refreshAgain = false;
          _listStale = true;
          final user = _userId;
          final page = await rest.request('GET', '/v1/conversations', query: {'limit': 100}) as Map;
          if (user != null && _userId != user) {
            _refreshAgain = true; // another user signed in: this list is not theirs
            continue;
          }
          final old = Map.of(_summaries);
          _summaries.clear();
          for (final s in page['data'] as List) {
            final sum = ConversationSummary.fromJson(Json.from(s as Map));
            putSummary(sum, old[sum.id]);
          }
          _listStale = false;
          _notifySummaries();
        } while (_refreshAgain);
      } finally {
        _refreshing = null;
      }
    }();
  }

  /// Stores [s]. Live events that arrived while the list was loading win over the older state in the list (internal).
  void putSummary(ConversationSummary s, ConversationSummary? old) {
    if (old != null && old.lastSeq > s.lastSeq) {
      s
        ..lastSeq = old.lastSeq
        ..lastMessage = old.lastMessage
        ..lastActivityAt = old.lastActivityAt
        ..unreadCount = old.unreadCount;
    }
    _summaries[s.id] = s;
  }

  // ------------------------------------------------------------------ conversations

  /// Internal: a conversation object already in memory.
  Conversation? cached(String id) => _convs[id];

  void dropConversation(String id) {
    _convs.remove(id);
    _summaries.remove(id);
    tracker.removed(id);
    _notifySummaries();
  }

  Future<Conversation> _materialize(Json c) {
    final id = c['id'] as String;
    // While it loads, callers wait for the finished object.
    final loading = _loading[id];
    if (loading != null) return loading;
    final existing = _convs[id];
    if (existing != null) return Future.value(existing);
    final conv = Conversation(this, c);
    _convs[id] = conv;
    late final Future<Conversation> run;
    run = () async {
      await null; // so that `run` is set before the cleanup below reads it
      try {
        await conv.loadLatest();
        outbox.restore(conv);
        final members = await rest.request('GET', '/v1/conversations/${seg(id)}/members') as Map;
        conv.members = [for (final m in members['data'] as List) Member.fromJson(Json.from(m as Map))];
        if (transport.isOpen) await conv.catchUp().catchError((_) {});
        return conv;
      } catch (_) {
        conv.close();
        if (identical(_convs[id], conv)) _convs.remove(id);
        rethrow;
      } finally {
        if (identical(_loading[id], run)) _loading.remove(id);
      }
    }();
    return _loading[id] = run;
  }

  // ------------------------------------------------------------------ presence

  final _presenceWatchers = <_PresenceWatch>[];

  Future<void> _rewatchPresence([_PresenceWatch? snapshotFor, int attempt = 0]) async {
    if (!transport.isOpen) return;
    final hello = transport.hello;
    final union = {for (final w in _presenceWatchers) ...w.userIds}.take(200).toList();
    try {
      final r = await transport.request('presence.watch', {'userIds': union}) as Map;
      for (final w in _presenceWatchers) {
        if (snapshotFor != null && w != snapshotFor) continue;
        for (final p in r['presence'] as List) {
          final pr = Presence.fromJson(Json.from(p as Map));
          if (w.userIds.contains(pr.userId)) w.controller.add(pr);
        }
      }
      _retries.remove('presence')?.cancel();
    } catch (e) {
      // The next try sends every watcher its snapshot; after a reconnect the next hello does it.
      if (_presenceWatchers.isNotEmpty) {
        _retryLater('presence', attempt, hello, e, () => _rewatchPresence(null, attempt + 1));
      }
    }
  }
}

/// `chat.conversations`.
class Conversations {
  final ByoTalkChat _chat;
  Conversations._(this._chat);

  /// The one-to-one conversation with [userId] (created on first use).
  Future<Conversation> direct(String userId) async =>
      _chat._materialize(Json.from(await _chat.rest.request('POST', '/v1/conversations',
          body: {
            'type': 'direct',
            'members': [userId]
          },
          idempotent: true) as Map));

  /// A group conversation; you become its owner.
  Future<Conversation> create({required List<String> members, String? name, Json? metadata}) async =>
      _chat._materialize(Json.from(await _chat.rest.request('POST', '/v1/conversations',
          body: {
            'type': 'group',
            'members': members,
            if (name != null) 'name': name,
            if (metadata != null) 'metadata': metadata,
          },
          idempotent: true) as Map));

  Future<Conversation> get(String id) async {
    final hit = await _chat._loading[id] ?? _chat._convs[id];
    if (hit != null) return hit;
    return _chat._materialize(Json.from(await _chat.rest.request('GET', '/v1/conversations/${seg(id)}') as Map));
  }

  /// One page of your conversations, most recent activity first.
  Future<Page<ConversationSummary>> list({int? limit, String? cursor}) async {
    final user = _chat._userId;
    final page = await _chat.rest.request('GET', '/v1/conversations', query: {'limit': limit, 'cursor': cursor}) as Map;
    final data = [for (final s in page['data'] as List) ConversationSummary.fromJson(Json.from(s as Map))];
    if (user == null || user == _chat._userId) {
      for (final s in data) {
        _chat.putSummary(s, _chat._summaries[s.id]);
      }
      _chat._notifySummaries();
    }
    return Page(data, page['nextCursor'] as String?);
  }

  /// Live list sorted by activity; updated by events and sync. Loads the list when first listened to.
  Stream<List<ConversationSummary>> watch() => _chat._summaryCtl.stream;
}

class _PresenceWatch {
  final List<String> userIds;
  final controller = StreamController<Presence>();
  _PresenceWatch(this.userIds);
}

/// `chat.presence`.
class PresenceApi {
  final ByoTalkChat _chat;
  PresenceApi._(this._chat);

  /// Online/offline for these users: a snapshot first, then changes. Cancel the subscription to stop
  /// (union of all watches ≤ 200 per connection).
  Stream<Presence> watch(List<String> userIds) {
    final w = _PresenceWatch(userIds.toSet().toList());
    w.controller
      ..onListen = () {
        _chat._presenceWatchers.add(w);
        _chat._rewatchPresence(w);
      }
      ..onCancel = () {
        _chat._presenceWatchers.remove(w);
        _chat._rewatchPresence();
      };
    return w.controller.stream;
  }
}
