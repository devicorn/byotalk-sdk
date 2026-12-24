# Unread tracking

One `UnreadTracker` per `Chat` is the single source of truth for unread counts. It is a pure state machine in `src/core/unread.ts`: no I/O, no timers except the injected `schedule`.

## Rules

1. Every input carries a message `seq`. A seq that is not newer than what the tracker already knows cannot change a count. Replays, races and late receipts are safe.
2. Own messages never count as unread.
3. A conversation count is capped at 99 (`UNREAD_CAP`). `capped` is true when any conversation is at the cap.
4. `ownRead(conversationId, seq)` is the signed-in user reading up to `seq`. It comes from a local `markRead` or from the user's own `receipt.read` on another device.
   - `seq >= lastSeq`: count becomes 0.
   - `seq >= baseSeq` (the last server-confirmed seq): count becomes the number of live unread messages above `seq`.
   - Otherwise the tracker cannot know the count and asks for one sync (`requestSync`, deduped until a sync row arrives).
5. A sync row (`syncRow`) replaces the server part of the count and keeps live messages that arrived after `row.lastSeq`.
6. `fullReload` drops conversations the server no longer lists.
7. Mute is tracked per conversation. `totalUnmuted` is the number to show on a badge.
8. Notifications are coalesced with `schedule` (default `queueMicrotask`). A listener gets `(state, changedConversationIds)`. A listener error never breaks the SDK.
9. `get()` returns a stable object until something changes.

## Preview

`preview` option: `"full"` (sanitized text), `"sender"` (default, sender id and type only), `"none"` (nothing). Text is one line, control and bidi characters removed, at most 120 code points. Whitespace is JavaScript's `\s` set, collapsed to one space. Removed: C0 and C1 controls, U+061C, U+200E, U+200F, U+202A-U+202E and U+2066-U+2069. ZWJ and ZWNJ stay (emoji and scripts need them).

## Snapshot

`toSnapshot()` and `fromSnapshot()` are a display cache only. After `fromSnapshot` the state is `stale` until a server reply confirms it. Previews are stored only when `persistPreview` is on.

## Native ports

Swift (`swift/`), Kotlin (`android/`) and Dart (`flutter/`) have count parity only: the same tracker rules, preview modes, `formatBadge` and the same vectors. They have no notifier, no push registration and no snapshot API. Known limits:

- Dart has no mute/unmute call, so `muted` comes from sync rows only.
- Sync rows carry no last message, so previews come only from live messages.
- Livestream conversations joined without membership get no count.
- If `markRead` fails on the server, the local 0 stays.

## Shared vectors

`test/vectors/unread.json` holds the behaviour cases. Every SDK port (TypeScript, Swift, Kotlin, Flutter, React Native) must run the same file and get the same totals.
