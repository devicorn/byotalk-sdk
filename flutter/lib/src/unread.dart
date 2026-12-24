import 'dart:async';

/// How much of the newest unread message the SDK exposes in [UnreadState.latest].
enum UnreadPreviewMode {
  /// Sanitized one-line text.
  full,

  /// Sender id and message type only (default).
  sender,

  /// Nothing.
  none,
}

const int unreadCap = 99;

/// Badge text: 0 gives "", above [max] gives "max+".
String formatBadge(int n, {int max = 9}) {
  if (n <= 0) return '';
  return n > max ? '$max+' : '$n';
}

/// The whitespace set of JavaScript's `\s` (the TS reference), so every port collapses the same characters.
bool _isSpace(int cp) =>
    cp == 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    cp == 0xa0 ||
    cp == 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp == 0x2028 ||
    cp == 0x2029 ||
    cp == 0x202f ||
    cp == 0x205f ||
    cp == 0x3000 ||
    cp == 0xfeff;

/// C0/C1 controls and the bidi controls (ALM, LRM, RLM, embeddings/overrides, isolates).
bool _isStripped(int cp) =>
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp == 0x061c ||
    cp == 0x200e ||
    cp == 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069);

/// One line, control and bidi characters removed, at most [max] code points.
String sanitizePreview(String text, {int max = 120}) {
  final out = <int>[];
  var lastSpace = false;
  for (final cp in text.runes) {
    if (_isSpace(cp)) {
      if (!lastSpace) out.add(0x20);
      lastSpace = true;
      continue;
    }
    lastSpace = false;
    if (_isStripped(cp)) continue;
    out.add(cp);
  }
  var start = 0;
  var end = out.length;
  while (start < end && out[start] == 0x20) {
    start++;
  }
  while (end > start && out[end - 1] == 0x20) {
    end--;
  }
  final flat = out.sublist(start, end);
  if (flat.length > max) return '${String.fromCharCodes(flat.sublist(0, max))}…';
  return String.fromCharCodes(flat);
}

class UnreadPreview {
  final String conversationId;
  final String messageId;
  final int seq;

  /// null in [UnreadPreviewMode.none].
  final String? senderId;
  final String type;

  /// Only in [UnreadPreviewMode.full], and only for text messages.
  final String? text;
  final String? createdAt;

  const UnreadPreview({
    required this.conversationId,
    required this.messageId,
    required this.seq,
    required this.senderId,
    required this.type,
    required this.text,
    required this.createdAt,
  });
}

class ConversationUnread {
  final String id;
  final int count;
  final int lastSeq;
  final int lastReadSeq;
  final bool? muted;
  final UnreadPreview? preview;

  const ConversationUnread({
    required this.id,
    required this.count,
    required this.lastSeq,
    required this.lastReadSeq,
    required this.muted,
    required this.preview,
  });
}

class UnreadState {
  /// Sum over all conversations.
  final int total;

  /// Sum over conversations that are not muted. Use this for badges.
  final int totalUnmuted;

  /// True when any conversation is at the cap (99).
  final bool capped;
  final bool stale;

  /// Newest unread preview among unmuted conversations.
  final UnreadPreview? latest;

  /// Conversations with count > 0.
  final List<ConversationUnread> conversations;
  final Map<String, ConversationUnread> byConversation;

  const UnreadState({
    required this.total,
    required this.totalUnmuted,
    required this.capped,
    required this.stale,
    required this.latest,
    required this.conversations,
    required this.byConversation,
  });

  static const UnreadState empty = UnreadState(
    total: 0,
    totalUnmuted: 0,
    capped: false,
    stale: false,
    latest: null,
    conversations: [],
    byConversation: {},
  );
}

class UnreadMessageInput {
  final String conversationId;
  final String id;
  final int seq;
  final String senderId;
  final String? type;
  final String? text;
  final String? createdAt;

  const UnreadMessageInput({
    required this.conversationId,
    required this.id,
    required this.seq,
    required this.senderId,
    this.type,
    this.text,
    this.createdAt,
  });
}

class UnreadSyncRow {
  final String id;
  final int lastSeq;
  final int unreadCount;
  final int? lastReadSeq;
  final bool? muted;
  final UnreadMessageInput? lastMessage;

  const UnreadSyncRow({
    required this.id,
    required this.lastSeq,
    required this.unreadCount,
    this.lastReadSeq,
    this.muted,
    this.lastMessage,
  });
}

class _Entry {
  final String id;
  int count = 0;
  int lastSeq = 0;
  int lastReadSeq = 0;
  bool? muted;
  int? baseSeq;
  List<int> recent = [];
  UnreadPreview? preview;
  int previewOrder = 0;
  _Entry(this.id);
}

/// Single source of truth for unread counts. Pure state machine.
/// Same rules and shared vectors as the TypeScript core (`test/vectors/unread.json`).
class UnreadTracker {
  UnreadTracker({
    required String? Function() me,
    void Function()? requestSync,
    void Function(void Function() fn)? schedule,
    UnreadPreviewMode preview = UnreadPreviewMode.sender,
  })  : _me = me,
        _requestSync = requestSync ?? (() {}),
        _schedule = schedule ?? scheduleMicrotask,
        _mode = preview;

  final String? Function() _me;
  final void Function() _requestSync;
  final void Function(void Function() fn) _schedule;
  final UnreadPreviewMode _mode;

  final Map<String, _Entry> _entries = {};
  final Map<int, void Function(UnreadState)> _listeners = {};
  int _nextListener = 0;
  bool _scheduled = false;
  UnreadState? _cache;
  bool _stale = false;
  bool _syncPending = false;
  int _order = 0;

  void Function() subscribe(void Function(UnreadState) cb) {
    final key = _nextListener++;
    _listeners[key] = cb;
    return () => _listeners.remove(key);
  }

  UnreadState get() {
    final c = _cache;
    if (c != null) return c;
    var total = 0;
    var unmuted = 0;
    var capped = false;
    UnreadPreview? latest;
    var latestOrder = -1;
    final list = <ConversationUnread>[];
    final by = <String, ConversationUnread>{};
    for (final e in _entries.values) {
      final cu = ConversationUnread(id: e.id, count: e.count, lastSeq: e.lastSeq, lastReadSeq: e.lastReadSeq, muted: e.muted, preview: e.preview);
      by[e.id] = cu;
      if (e.count <= 0) continue;
      list.add(cu);
      total += e.count;
      if (e.muted != true) {
        unmuted += e.count;
        final p = e.preview;
        if (p != null && e.previewOrder > latestOrder) {
          latest = p;
          latestOrder = e.previewOrder;
        }
      }
      if (e.count >= unreadCap) capped = true;
    }
    list.sort((a, b) => a.id.compareTo(b.id));
    final s = UnreadState(
      total: total,
      totalUnmuted: unmuted,
      capped: capped,
      stale: _stale,
      latest: latest,
      conversations: List.unmodifiable(list),
      byConversation: Map.unmodifiable(by),
    );
    _cache = s;
    return s;
  }

  // inputs

  void message(UnreadMessageInput m) {
    final e = _entry(m.conversationId);
    if (m.seq <= e.lastSeq) return;
    e.lastSeq = m.seq;
    final mine = _me();
    if (mine != null && m.senderId == mine) {
      // own message: never unread
    } else {
      e.count = e.count + 1 > unreadCap ? unreadCap : e.count + 1;
      e.recent.add(m.seq);
      while (e.recent.length > unreadCap) {
        e.recent.removeAt(0);
      }
      _setPreview(e, m, fromSync: false);
    }
    _entries[e.id] = e;
    _touch();
  }

  void syncRow(UnreadSyncRow row) {
    _apply(row);
    _syncPending = false;
    _touch();
  }

  void fullReload(List<UnreadSyncRow> rows) {
    final seen = <String>{};
    for (final r in rows) {
      _apply(r);
      seen.add(r.id);
    }
    _entries.removeWhere((k, _) => !seen.contains(k));
    _stale = false;
    _syncPending = false;
    _touch();
  }

  void ownRead(String cid, int seq) {
    final e = _entry(cid);
    if (seq <= e.lastReadSeq) return;
    e.lastReadSeq = seq;
    e.recent = e.recent.where((s) => s > seq).toList();
    final p = e.preview;
    if (p != null && p.seq <= seq) e.preview = null;
    var wantSync = false;
    final base = e.baseSeq;
    if (seq >= e.lastSeq) {
      e.count = 0;
      e.recent = [];
      e.preview = null;
    } else if (base != null && seq >= base) {
      e.count = e.recent.length;
    } else {
      wantSync = true;
    }
    _entries[cid] = e;
    _touch();
    if (wantSync && !_syncPending) {
      _syncPending = true;
      _requestSync();
    }
  }

  void deleted(String cid, int seq) {
    final e = _entries[cid];
    if (e == null) return;
    final i = e.recent.indexOf(seq);
    if (i < 0) return;
    e.recent.removeAt(i);
    e.count = e.count - 1 < 0 ? 0 : e.count - 1;
    if (e.preview?.seq == seq || e.count == 0) e.preview = null;
    _touch();
  }

  void removed(String cid) {
    if (_entries.remove(cid) != null) _touch();
  }

  void muted(String cid, bool value) {
    final e = _entry(cid);
    if (e.muted == value) return;
    e.muted = value;
    _entries[cid] = e;
    _touch();
  }

  void markStale() {
    if (_stale) return;
    _stale = true;
    _touch();
  }

  void clear() {
    _entries.clear();
    _stale = false;
    _syncPending = false;
    _touch();
  }

  // internals

  _Entry _entry(String id) => _entries[id] ?? _Entry(id);

  void _apply(UnreadSyncRow row) {
    final e = _entry(row.id);
    final lr = row.lastReadSeq;
    if (lr != null && lr > e.lastReadSeq) e.lastReadSeq = lr;
    final base = e.baseSeq;
    if (base == null || row.lastSeq >= base) {
      final live = e.recent.where((s) => s > row.lastSeq).toList();
      e.recent = live;
      final unread = row.unreadCount < 0 ? 0 : row.unreadCount;
      final gap = row.lastSeq - e.lastReadSeq;
      final server = unread < (gap < 0 ? 0 : gap) ? unread : (gap < 0 ? 0 : gap);
      final sum = server + live.length;
      e.count = sum > unreadCap ? unreadCap : sum;
      if (row.lastSeq > e.lastSeq) e.lastSeq = row.lastSeq;
      e.baseSeq = row.lastSeq;
    }
    final m = row.muted;
    if (m != null) e.muted = m;
    final lm = row.lastMessage;
    if (lm != null) {
      final p = e.preview;
      if (p == null || lm.seq > p.seq) _setPreview(e, lm, fromSync: true);
    }
    if (e.count == 0) e.preview = null;
    _entries[e.id] = e;
  }

  void _setPreview(_Entry e, UnreadMessageInput m, {required bool fromSync}) {
    final type = m.type ?? 'text';
    String? text;
    final raw = m.text;
    if (_mode == UnreadPreviewMode.full && type == 'text' && raw != null) text = sanitizePreview(raw);
    e.preview = UnreadPreview(
      conversationId: e.id,
      messageId: m.id,
      seq: m.seq,
      senderId: _mode == UnreadPreviewMode.none ? null : m.senderId,
      type: type,
      text: text,
      createdAt: m.createdAt,
    );
    if (fromSync) {
      if (e.previewOrder == 0) {
        _order += 1;
        e.previewOrder = _order;
      }
    } else {
      _order += 1;
      e.previewOrder = _order;
    }
  }

  void _touch() {
    _cache = null;
    if (_scheduled) return;
    _scheduled = true;
    _schedule(_flush);
  }

  void _flush() {
    _scheduled = false;
    final s = get();
    for (final cb in _listeners.values.toList()) {
      try {
        cb(s);
      } catch (_) {}
    }
  }
}
