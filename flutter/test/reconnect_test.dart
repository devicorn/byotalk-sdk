// What happens to unsent messages, the conversation list and message history when the connection comes and goes.
import 'dart:async';
import 'dart:convert';

import 'package:byotalk/byotalk.dart';
import 'package:byotalk/src/chat.dart' show OutboxEntry;
import 'package:byotalk/src/rest.dart' show AuthManager;
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

const day = '2026-01-01T00:00:00.000Z';

/// A realtime server and a REST API.
class FakeServer {
  String user = 'u1';

  /// The answer to message.send: 'ack', an error code, or null for silence.
  String? Function(String text) answer = (_) => 'ack';

  /// The sync answer; null is a server error.
  Map<String, Object?>? Function() sync = () => synced('k');
  final routes = <String, (int, Object) Function()>{
    '/v1/conversations/c1': () => (200, conversation('c1')),
  };
  final sent = <String>[];
  final sockets = <FakeSocket>[];

  late final http.Client rest = MockClient((req) async {
    final (status, body) =
        routes[req.url.path]?.call() ?? (200, {'data': <Object>[], 'hasMore': false, 'nextCursor': null});
    return http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});
  });

  void push(Map<String, Object?> frame) => sockets.last.receive(frame);

  Map<String, Object?>? reply(Map<String, dynamic> f) {
    if (f['t'] == 'auth') {
      return {
        't': 'hello',
        'd': {'sessionId': 's', 'userId': user, 'heartbeatMs': 25000}
      };
    }
    final id = f['id'];
    if (id == null) return null;
    Map<String, Object?> ack(Object d) => {'t': 'ack', 're': id, 'd': d};
    Map<String, Object?> error(String code) => {'t': 'error', 're': id, 'code': code, 'message': 'no'};
    if (f['t'] == 'sync') {
      final d = sync();
      return d == null ? error('internal') : ack(d);
    }
    final text = (f['d'] as Map?)?['text'] as String?;
    if (f['t'] != 'message.send' || text == null) return ack(<String, Object>{});
    sent.add(text);
    final a = answer(text);
    if (a == null) return null;
    return a == 'ack' ? ack({'id': 'm_${sent.length}', 'seq': sent.length, 'createdAt': day}) : error(a);
  }
}

class FakeSocket implements WebSocketChannel {
  final FakeServer server;
  final _in = StreamController<dynamic>();
  FakeSocket(this.server);
  @override
  int? closeCode;
  @override
  String? closeReason;
  @override
  Stream get stream => _in.stream;
  @override
  late final WebSocketSink sink = _FakeSink(this);
  @override
  Future<void> get ready => Future.value();
  @override
  String? get protocol => null;
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);

  void receive(Map<String, Object?> frame) {
    if (!_in.isClosed) _in.add(jsonEncode(frame));
  }

  void drop() {
    closeCode = 1006;
    _in.close();
  }
}

class _FakeSink implements WebSocketSink {
  final FakeSocket s;
  _FakeSink(this.s);
  @override
  void add(dynamic data) {
    final r = s.server.reply(jsonDecode(data as String) as Map<String, dynamic>);
    if (r != null) scheduleMicrotask(() => s.receive(r));
  }

  @override
  Future close([int? code, String? reason]) async {}
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

Map<String, Object?> synced(String cursor, {List<Object> rows = const [], bool full = false}) =>
    {'conversations': rows, 'removed': <Object>[], 'cursor': cursor, 'fullReload': full};

Map<String, Object?> conversation(String id, {String type = 'group'}) =>
    {'id': id, 'type': type, 'name': id, 'metadata': <String, Object>{}, 'lastSeq': 0, 'createdAt': day};

Map<String, Object?> row(String id) => {
      'id': id,
      'type': 'group',
      'name': id,
      'metadata': <String, Object>{},
      'lastSeq': 1,
      'unreadCount': 0,
      'lastReadSeq': 1,
      'muted': false,
      'lastActivityAt': day,
      'lastMessage': null,
    };

Map<String, Object?> message(int seq) => {
      'id': 'm$seq',
      'conversationId': 'c1',
      'seq': seq,
      'senderId': 'u9',
      'text': 't$seq',
      'attachments': <Object>[],
      'metadata': <String, Object>{},
      'version': 1,
      'createdAt': day,
    };

(int, Object) refused() => (
      400,
      {
        'error': {'code': 'internal', 'type': 'internal', 'message': 'no'}
      }
    );

(int, Object) page(List<Object> data) => (200, {'data': data, 'hasMore': false, 'nextCursor': null});

bool Function() once() {
  var used = false;
  return () => used ? false : used = true;
}

void main() {
  late FakeServer server;
  setUp(() => server = FakeServer());

  ByoTalkChat newChat({Persistence? store, Future<String> Function()? token}) => ByoTalkChat(
      env: 'env_1',
      token: token ?? () async => 't',
      baseUrl: 'https://fake.test',
      persistence: store,
      httpClient: server.rest,
      connector: (_, __) {
        final s = FakeSocket(server);
        server.sockets.add(s);
        return s;
      });

  Future<void> until(FutureOr<bool> Function() ok) async {
    for (var i = 0; i < 800; i++) {
      if (await ok()) return;
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    fail('Timed out');
  }

  Future<String> code(Future<Object?> f) =>
      f.then((_) => 'ok', onError: (Object e) => (e as ChatException).code).timeout(const Duration(seconds: 8));

  /// Queues a message now; the result is 'ok' or the error code.
  Future<String> send(ByoTalkChat chat, String text, [int after = 0]) => code(chat.outbox.enqueue(OutboxEntry(
      clientMsgId: text,
      cid: 'c1',
      payload: {'cid': 'c1', 'clientMsgId': text, 'text': text},
      createdAt: DateTime.now().millisecondsSinceEpoch + after)));

  group('unsent messages', () {
    test('a failed message is sent again before the ones behind it', () async {
      final first = once();
      server.answer = (t) => t == 'a' && first() ? 'internal' : 'ack';
      final chat = newChat();
      await chat.connect();
      expect(await Future.wait([send(chat, 'a'), send(chat, 'b', 1)]), ['ok', 'ok']);
      expect(server.sent, ['a', 'a', 'b']);
      await chat.disconnect();
    });

    test('a refused message does not hold back the next', () async {
      server.answer = (t) => t == 'a' ? 'forbidden' : 'ack';
      final chat = newChat();
      await chat.connect();
      expect(await Future.wait([send(chat, 'a'), send(chat, 'b', 1)]), ['forbidden', 'ok']);
      await chat.disconnect();
    });

    test('another user never sends the messages of the previous one', () async {
      server.answer = (_) => null;
      final chat = newChat();
      await chat.connect();
      final secret = send(chat, 'secret');
      await until(() => server.sent.length == 1);
      await chat.disconnect();
      server
        ..user = 'u2'
        ..answer = (_) => 'ack';
      await chat.connect();
      expect(await secret, 'signed_out');
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(server.sent, ['secret']);
      await chat.disconnect();
    });

    test('show again after a restart', () async {
      final store = MemoryPersistence();
      server.answer = (_) => null;
      final first = newChat(store: store);
      await first.connect();
      unawaited(send(first, 'later').catchError((_) => ''));
      await until(() async => server.sent.isNotEmpty && await store.get(first.key('outbox')) != null);
      await first.disconnect();

      final second = newChat(store: store);
      await second.connect();
      final m = (await second.conversations.get('c1')).messages.getByClientId('later');
      expect((m?.status, m?.text), (MessageStatus.sending, 'later'));
      await second.disconnect();
    });

    test('are gone after clearLocalData', () async {
      final store = MemoryPersistence();
      server.answer = (_) => null;
      final chat = newChat(store: store);
      await chat.connect();
      final key = chat.key('outbox');
      final gone = send(chat, 'gone');
      await until(() async => server.sent.isNotEmpty && await store.get(key) != null);
      await chat.clearLocalData();
      expect(await gone, 'signed_out');
      await chat.disconnect();
      expect(await store.get(key), isNull);
    });
  });

  group('the connection', () {
    test('disconnect ends a waiting connect', () async {
      final chat = newChat(token: () => Completer<String>().future);
      final waiting = code(chat.connect());
      await until(() => chat.connectionState == ChatConnectionState.connecting);
      await chat.disconnect();
      expect(await waiting, 'disconnected');
    });

    test('a failed sync is tried again on the same connection', () async {
      final first = once();
      server.sync = () => first() ? null : synced('k2');
      final store = MemoryPersistence();
      final chat = newChat(store: store);
      await chat.connect();
      await until(() async => await store.get(chat.key('cursor')) == 'k2');
      expect(server.sockets, hasLength(1));
      await chat.disconnect();
    });
  });

  group('the conversation list', () {
    test('drops the conversations left while offline after a full reload', () async {
      server.routes['/v1/conversations'] = () => page([row('c1'), row('c2')]);
      server.routes['/v1/conversations/show'] = () => (200, conversation('show', type: 'livestream'));
      final chat = newChat();
      await chat.connect();
      var seen = <String>[];
      final watching = chat.conversations.watch().listen((l) => seen = l.map((s) => s.id).toList()..sort());
      await until(() => seen.join() == 'c1c2');
      await chat.conversations.get('c1');
      final show = await chat.conversations.get('show');
      server.routes['/v1/conversations'] = () => page([row('c2')]);
      server.sync = () => synced('k3', rows: [
            {'id': 'c2', 'lastSeq': 1, 'unreadCount': 0}
          ], full: true);
      server.push({'t': 'resync_hint'});
      await until(() => seen.join() == 'c2' && chat.cached('c1') == null);
      expect(chat.cached('show'), same(show)); // a livestream can be watched without being a member
      await watching.cancel();
      await chat.disconnect();
    });

    test('that did not load is loaded after a reconnect, even when nothing changed', () async {
      var broken = true;
      server.routes['/v1/conversations'] = () => broken ? refused() : page([row('c1')]);
      final chat = newChat();
      await chat.connect();
      final failed = chat.errors.first;
      var seen = <String>[];
      final watching = chat.conversations.watch().listen((l) => seen = [for (final s in l) s.id]);
      await failed;
      broken = false;
      server.sockets.last.drop();
      await until(() => seen.join() == 'c1');
      await watching.cancel();
      await chat.disconnect();
    });
  });

  test('a gap is closed after a failed catch-up', () async {
    var broken = true;
    server.routes['/v1/conversations/c1/events'] = () => broken
        ? refused()
        : page([
            for (final seq in [1, 2]) {'seq': seq, 'type': 'message.new', 'message': message(seq)}
          ]);
    final chat = newChat();
    await chat.connect();
    final conv = await chat.conversations.get('c1');
    await expectLater(conv.catchUp(), throwsA(isA<ChatException>()));
    server.push({
      't': 'event',
      'cid': 'c1',
      'seq': 3,
      'e': 'message.new',
      'd': {'message': message(3)}
    });
    await Future<void>.delayed(const Duration(milliseconds: 100));
    broken = false;
    await until(() => conv.messages.items.map((m) => m.seq).join() == '123');
    await chat.disconnect();
  });

  test('a token provider that never answers times out', () async {
    final auth = AuthManager(() => Completer<String>().future, timeout: const Duration(milliseconds: 50));
    expect(await code(auth.get()), 'token_provider');
  });
}
