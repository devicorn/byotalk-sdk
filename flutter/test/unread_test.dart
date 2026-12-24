import 'dart:convert';
import 'dart:io';

import 'package:byotalk/src/unread.dart';
import 'package:test/test.dart';

UnreadMessageInput _msg(Map s, {String? text}) => UnreadMessageInput(
      conversationId: s['cid'] as String,
      id: s['id'] as String,
      seq: (s['seq'] as num).toInt(),
      senderId: s['sender'] as String,
      text: text,
    );

({UnreadState state, int syncRequests}) _run(Map c, UnreadPreviewMode mode) {
  var syncRequests = 0;
  final me = c['me'] as String;
  final t = UnreadTracker(me: () => me, requestSync: () => syncRequests++, schedule: (fn) => fn(), preview: mode);
  final steps = [for (final s in c['steps'] as List) s as Map];
  final rep = c['repeat'] as Map?;
  if (rep != null) {
    for (var s = (rep['from'] as num).toInt(); s <= (rep['to'] as num).toInt(); s++) {
      steps.add({'op': 'message', 'cid': rep['cid'], 'id': 'm$s', 'seq': s, 'sender': rep['sender']});
    }
  }
  for (final s in steps) {
    switch (s['op']) {
      case 'message':
        final tr = s['textRepeat'] as Map?;
        final text = tr != null ? (tr['unit'] as String) * (tr['times'] as num).toInt() : s['text'] as String?;
        t.message(_msg(s, text: text));
      case 'syncRow':
        t.syncRow(UnreadSyncRow(
            id: s['id'] as String, lastSeq: (s['lastSeq'] as num).toInt(), unreadCount: (s['unreadCount'] as num).toInt()));
      case 'fullReload':
        t.fullReload([
          for (final r in s['rows'] as List)
            UnreadSyncRow(
              id: (r as Map)['id'] as String,
              lastSeq: (r['lastSeq'] as num).toInt(),
              unreadCount: (r['unreadCount'] as num).toInt(),
              lastReadSeq: (r['lastReadSeq'] as num?)?.toInt(),
              muted: r['muted'] as bool?,
            )
        ]);
      case 'ownRead':
        t.ownRead(s['cid'] as String, (s['seq'] as num).toInt());
      case 'deleted':
        t.deleted(s['cid'] as String, (s['seq'] as num).toInt());
      case 'removed':
        t.removed(s['cid'] as String);
      case 'muted':
        t.muted(s['cid'] as String, s['muted'] as bool);
      default:
        throw StateError('unknown op ${s['op']}');
    }
  }
  return (state: t.get(), syncRequests: syncRequests);
}

void main() {
  final vectors = jsonDecode(File('../test/vectors/unread.json').readAsStringSync()) as Map;
  final mode = UnreadPreviewMode.values.byName(vectors['preview'] as String);

  group('unread vectors', () {
    for (final raw in vectors['cases'] as List) {
      final c = raw as Map;
      test(c['name'] as String, () {
        final r = _run(c, mode);
        final e = c['expect'] as Map;
        expect(r.state.total, e['total']);
        expect(r.state.totalUnmuted, e['totalUnmuted']);
        expect(r.state.capped, e['capped']);
        expect(r.syncRequests, e['syncRequests']);
        expect(r.state.latest?.seq, e['latestSeq']);
        if (e['latestConversation'] != null) expect(r.state.latest?.conversationId, e['latestConversation']);
        if (e.containsKey('latestText')) expect(r.state.latest?.text, e['latestText']);
        if (e['latestTextCodePoints'] != null) {
          expect((r.state.latest?.text ?? '').runes.length, e['latestTextCodePoints']);
        }
        for (final en in (e['byConversation'] as Map).entries) {
          final got = r.state.byConversation[en.key];
          expect(got, isNotNull, reason: 'missing ${en.key}');
          final want = en.value as Map;
          expect(got!.count, want['count']);
          expect(got.lastSeq, want['lastSeq']);
          expect(got.lastReadSeq, want['lastReadSeq']);
        }
      });
    }
  });

  group('helpers', () {
    test('formatBadge', () {
      expect(formatBadge(0), '');
      expect(formatBadge(-3), '');
      expect(formatBadge(3), '3');
      expect(formatBadge(9), '9');
      expect(formatBadge(10), '9+');
      expect(formatBadge(99, max: 99), '99');
      expect(formatBadge(100, max: 99), '99+');
    });

    test('sanitizePreview strips controls and collapses whitespace', () {
      expect(sanitizePreview('a\u202Eb\n\nc\u0007'), 'ab c');
    });
  });

  group('preview modes', () {
    UnreadState feed(UnreadPreviewMode m) {
      final t = UnreadTracker(me: () => 'me', schedule: (fn) => fn(), preview: m);
      t.message(const UnreadMessageInput(conversationId: 'c', id: 'm', seq: 1, senderId: 'bob', text: 'secret'));
      return t.get();
    }

    test('sender: id only', () {
      final l = feed(UnreadPreviewMode.sender).latest!;
      expect(l.senderId, 'bob');
      expect(l.text, isNull);
    });
    test('none: nothing', () {
      final l = feed(UnreadPreviewMode.none).latest;
      expect(l?.senderId, isNull);
      expect(l?.text, isNull);
    });
  });

  group('state caching and scheduling', () {
    test('get() is identical until a change', () {
      final t = UnreadTracker(me: () => 'me', schedule: (fn) => fn());
      t.message(const UnreadMessageInput(conversationId: 'c', id: 'm1', seq: 1, senderId: 'bob'));
      expect(identical(t.get(), t.get()), isTrue);
      final before = t.get();
      t.message(const UnreadMessageInput(conversationId: 'c', id: 'm2', seq: 2, senderId: 'bob'));
      expect(identical(t.get(), before), isFalse);
    });

    test('default microtask scheduler batches to one listener call', () async {
      final t = UnreadTracker(me: () => 'me');
      var calls = 0;
      t.subscribe((_) => calls++);
      t.message(const UnreadMessageInput(conversationId: 'c', id: 'a', seq: 1, senderId: 'bob'));
      t.message(const UnreadMessageInput(conversationId: 'c', id: 'b', seq: 2, senderId: 'bob'));
      await Future<void>.microtask(() {});
      expect(calls, 1);
    });
  });
}
