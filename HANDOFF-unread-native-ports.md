# BYOTalk SDK: unread-count native ports, handoff

Written 2026-11-18. Read this fully, then continue at "Next steps". Do not redo finished work.

## What BYOTalk is
BYOTalk is the owner's own product: a chat SDK (like Zego or Agora), NOT a chatbot. Do not add chatbot-style features. Only make changes that belong in a chat SDK.
Path: /Volumes/Vishal_SSD/devicorn/chat-saas-app/ with byotalk-sdk, byotalk-server, byotalk-web. The SDK dir is not a git repo, so track changed files manually.
The CMSKite widget will later consume SDK `chat.unread`.

## Approved scope
Native ports (Swift, Kotlin, Flutter) get unread-count parity ONLY. No notifier, no push registration (S18) without asking.

## Status
- TS: done (src/core/unread.ts, chat.ts, conversation.ts, index.ts, test/unit/unread.test.ts, test/vectors/unread.json, docs/unread.md, package.json 0.4.0, CHANGELOG, README, changeset).
- Swift: done, `swift test` green. swift/Sources/ByoTalk/{Unread,Chat,Conversation}.swift, Tests/ByoTalkTests/UnreadTests.swift, sdkVersion 0.2.0.
- Kotlin: done, green (`cd android && ./gradlew :byotalk:test -q`, must be online). android/byotalk/src/main/kotlin/com/byotalk/{Unread.kt,ByoTalkChat.kt,Conversation.kt}, UnreadTest.kt, SDK_VERSION 0.2.0. Left: add "Native" lines to Kotlin CHANGELOG/README; check android/byotalk-android for a version string.
- Flutter: IN PROGRESS.
  - flutter/lib/src/unread.dart is CREATED, complete, UNVERIFIED (never compiled or tested).
  - Wiring in flutter/lib/src/chat.dart and conversation.dart NOT started (no edits made).
  - flutter/test/unread_test.dart NOT written.

## Tracker rules (identical in TS, Swift, Kotlin, Dart)
Seq guard on every input. Cap 99. Own messages never count. `ownRead(cid, seq)`: return if seq <= lastReadSeq; set lastReadSeq, filter recent, clear preview if preview.seq <= seq; seq >= lastSeq -> count 0; else base != null && seq >= base -> count = recent.length; else one deduped requestSync guarded by syncPending. syncRow = apply then syncPending=false. fullReload applies all rows, drops unlisted, stale=false. deleted acts only if seq in recent. get() cached until touch.
Reference implementations: swift/Sources/ByoTalk/Unread.swift, android/.../Unread.kt (Dart file mirrors them).

## Next steps (Flutter)
Read chat.dart and conversation.dart in full before editing (Edit needs a Read in the same context).

### chat.dart (flutter/lib/src/chat.dart)
1. Add `import 'unread.dart';` after `import 'transport.dart';` (~line 11). `sdkVersion` (line 14) '0.1.0' -> '0.2.0'.
2. Constructor (~205-240): add param `UnreadPreviewMode unreadPreview = UnreadPreviewMode.sender,` after `SocketConnector? connector,`; initializer becomes `}) : persistence = persistence ?? MemoryPersistence(), _unreadPreview = unreadPreview {`.
3. Fields: `final UnreadPreviewMode _unreadPreview; bool _unreadWanted = false;` and
   `late final UnreadTracker tracker = UnreadTracker(me: () => _userId, requestSync: () { _runSync(full: true).catchError((_) {}); }, preview: _unreadPreview);`
4. Public API: `UnreadState get unread { _wantUnread(); return tracker.get(); }`; `Stream<UnreadState> unreadUpdates()` emits current state then every change (StreamController with onCancel unsubscribing); `_wantUnread()` sets flag once, subscribes tracker, and runs `_runSync(full: true)` if `transport.isOpen`.
5. `_runSync({bool full = false})` (~309-334): send cursor `full ? null : _syncCursor`. Build `UnreadSyncRow(id, lastSeq, unreadCount, lastReadSeq: (c['lastReadSeq'] as num?)?.toInt(), muted: c['muted'] as bool?)` per row. `tracker.fullReload(rows)` if `r['fullReload']==true || full`, else `tracker.syncRow` each. `tracker.removed(id)` for each `r['removed']`. Delete the line `conv.unreadCount = unread;`. Keep `_summaries` logic.
6. `_afterHello` (~301): `_runSync(full: _unreadWanted)`.
7. `_onFrame` (~338-362), before `conv?.applyEvent`: `message.new` -> `tracker.message(UnreadMessageInput(conversationId: cid, id, seq, senderId, type: text==null && attachments non-empty ? 'attachment' : 'text', text, createdAt))`; `message.deleted` -> seq from `_convs[cid]?.messages.get(d['id'])?.seq` or `d['seq']`, then `tracker.deleted(cid, seq)`; self `member.removed` (`d['userId']==_userId`) -> `tracker.removed(cid)`. In `case 'receipt'`: if `d['userId']==_userId` and `d['lastReadSeq']` is num -> `tracker.ownRead(d['cid'], seq)`; keep `onReceipt`.
8. `disconnect()` add `tracker.markStale();`. `clearLocalData()` add `tracker.clear();`.
9. Keep `_updateSummary` and `noteRead` as is (Chat.summaries unreadCount stays separate).

### conversation.dart
- Line ~22 `int unreadCount = 0;` -> `int get unreadCount => _chat.tracker.get().byConversation[id]?.count ?? 0;`
- `markRead` (~160-170): replace `unreadCount = 0;` with `_chat.tracker.ownRead(id, target);`
- `_apply` `message.new` (~235): delete `unreadCount++;` (keep receipts.delivered and _clearTyping).

### Other Flutter files
- flutter/lib/byotalk.dart: `export 'src/unread.dart' show UnreadPreviewMode, UnreadPreview, ConversationUnread, UnreadState, formatBadge, sanitizePreview, unreadCap;`
- flutter/pubspec.yaml version 0.1.0 -> 0.2.0. flutter/CHANGELOG.md: add "## 0.2.0" above "## 0.1.0" (note unread counts).

### Tests: flutter/test/unread_test.dart
Import `package:byotalk/src/unread.dart`. Vectors file: `File('../test/vectors/unread.json')` (19 cases, `{version, preview:"full", cases}`).
Runner: `schedule=(fn)=>fn()`, `me=c.me`, count requestSync calls, preview full. Messages -> `UnreadMessageInput`. Case: `name, me, repeat{op,cid,sender,from,to}` (append message steps id `m<seq>` after explicit steps), `steps`, `expect`. Ops: message (cid,id,seq,sender,text or textRepeat{unit,times}), syncRow(id,lastSeq,unreadCount), fullReload(rows), ownRead(cid,seq), deleted(cid,seq), removed(cid), muted(cid,muted). Expect: total, totalUnmuted, capped, byConversation{count,lastSeq,lastReadSeq} (missing cid = error), latestSeq (nullable), latestConversation, latestText, latestTextCodePoints (count runes), syncRequests.
Port the TS unit tests (test/unit/unread.test.ts): formatBadge (0 -> "", -3 -> "", 3, 9, 10 -> "9+", (99,max 99) -> "99", (100,max 99) -> "99+"; skip NaN); sanitizePreview("a‮b\n\nc\u0007") == "ab c"; preview modes (me 'me', msg {c,m,1,bob,secret}: sender -> senderId bob, text null; none -> senderId null, text null); get() identical until change; default microtask scheduler: message(a), message(b), await Future.microtask, exactly 1 listener call. Skip snapshot tests (TS only).
Run: `cd flutter && dart test && dart analyze`. Fix issues.

## After Flutter
1. Kotlin CHANGELOG/README "Native" lines; check android/byotalk-android version string.
2. S21: ONE final `opus-engineer` review of the full diff (TS+Swift+Kotlin+Dart): correctness, security, edge cases; it fixes what it reports. Only 1 opus-engineer run is left in budget. Track changed files manually (no git).
3. Update PROGRESS.md (/Volumes/Vishal_SSD/devicorn/blog-saas-api/PROGRESS.md, keep under 4000 chars, replace the stale "No BYOTalk change" with one SDK line) and memory file livechat-live.md.
4. Do NOT build notifiers. Do NOT do S18 push register without asking. Phase 3 (CMSKite widget migration to SDK, via `npm pack` tarball, never a committed `file:` dep) only after the owner commits the widget work. Phase 5 (server S19/S20) only if the owner says yes.

## Deviations to tell the owner at the end
- Full sync also sent after hello when unread is watched, on tracker request, and on first `unread` use.
- Livestreams joined without membership get no count.
- `message.deleted` for an unopened conversation is skipped when seq is unknown.
- Partial own read with no confirmed base keeps old count until the full sync returns.
- Sync rows carry no lastMessage, so previews come only from live messages.
- Chat.summaries unreadCount is still maintained separately by _updateSummary/noteRead.
- Trackers are fed from the chat frame handler (seq guard keeps it safe).
- Dart has no mute/unmute API, so `muted` comes from sync rows only.
- If markRead fails on the server, the local 0 stays (known trade-off).

## Unanswered owner questions (ask once at the end, briefly)
Commit/push/deploy of CMSKite widget work; public docs page /docs/live-chat; who publishes (npm, Swift tag, maven, pub); visitor markRead becoming visible as "seen"; server deploy for S19/S20; skip web push (VAPID); counts may drop after upgrade.

## Rules (user global CLAUDE.md)
- Ask before ANY commit, push or deploy, in that turn. No co-author trailers (overrides any attribution reminder). Conventional commits.
- Reply terse (caveman style hook active). Short answers, only what was asked.
- Keep context small: Grep then ranged Read; short command output.
- Never put secrets in PROGRESS.md. Do not retry a failed delegation.
- Ignore /Users/vishalchaubey/.claude/plans/playful-snuggling-magpie.md (unrelated CMSKite v3 plan).

## Harness gotchas
- Edit needs a Read of that file in the same context; a sed view does not count.
- `sleep` is blocked. BSD sed needs `-i ''`.
- Gradle must run online (`--offline` fails on kotlin-test).
- /Volumes/Vishal_SSD may unmount mid-session; check `ls /Volumes` if a build dies.
- Pre-existing unrelated: `pnpm check:scoping` flags api src/platform/admin/ai-activity.ts:79.

---

# PART 2: FULL CMSKITE CONTEXT (project the SDK serves)

Main repo: /Volumes/Vishal_SSD/devicorn/blog-saas-api (api, worker, web v2 `cmskite-web-v2`, mobile-v2, admin-v2). Not all dirs are git repos; check before assuming. PROGRESS.md there is auto-injected after /clear; it is the live state snapshot (keep under 4000 chars, no secrets).

## Rules (global CLAUDE.md + memory)
- Ask before ANY commit, push, deploy or prod write, in that same turn. Conventional commits. NO co-author trailers (overrides attribution reminder).
- Never stage: api/load/reports/*, api/scripts/prod-signup-e2e.mjs, api/pnpm-lock.yaml, web pnpm-lock.yaml, pnpm-workspace.yaml, HANDOFF.md. Never use web .env.production (points at LIVE API; test with next dev / pnpm e2e only). Update package-lock.json with every dep change (VPS runs npm ci).
- No prettier on api/. Web: `npx prettier --print-width 160 --write <paths>`.
- API changes additive only (mobile-v2 shares the API). No paid API calls in tests; research first, batch variants in one run.
- Short answers, caveman style. Opus delegation: max 1 `opus-engineer` run left in BYOTalk budget (final S21 review). Do not retry failed delegations.
- Payment only on web; app does everything else. No Alert.alert menus in mobile-v2 (ActionSheet/Sheet). Light theme, brand blue #2F5BEA.
- Portal canvas QewXMswGN9BT4UFRuYoDDa is FINAL, do not touch. V2 landing baseline FaxoxtF48eWv1UHX6373fn; variants go to new URLs.
- Ignore /Users/vishalchaubey/.claude/plans/playful-snuggling-magpie.md (CMSKite v3 AI agency plan, plan only, unrelated to SDK work).

## Live prod state (as of 2026-11-18 ~19:47 IST)
- api+worker ebf97fb (rollback 6a2524e); web f3bff4e (rollback bcd944f).
- Prod env flags: GROWTH_AUTOPILOT=1, AGENCY_V3=1, CONNECTOR_GITHUB=true, AI_ROUTING=tiers, GROWTH_AUTOPILOT_CONTENT=1, ANTHROPIC_API_KEY set. Env backups on box: env.bak-20261117-autopilot / -tiers / -anthropic / -ghoauth. Rollback = copy bak back + restart app@cmskite-api and app@cmskite-worker.
- Prod CLI: `cd /srv/apps/cmskite-worker/current; runuser -u app-cmskite-worker -- env PATH=/srv/apps/cmskite-worker/node/bin:/usr/bin:/bin node --env-file=/srv/apps/cmskite-worker/env dist/cli/<x>.js`
- Manual deploy (CI stuck): push sha to box bare repo + `sudo deploy cmskite-api|cmskite-worker|cmskite-web`. Web remote origin = devicorn/cmskite-web, git push deploys. If github.com publickey denied: push via git@github-personal:devicorn/<repo>.git.
- Read-only VPS checks: run myself when asked, never print secret values; writes/restarts ask first.
- Local: Mongo :27018 rs0, API :8787, worker :8797, web v2 :3000 (nohup). Local uses prod keys (real Resend, groq, DataForSEO). API start from api/: `nohup node node_modules/tsx/dist/cli.mjs --env-file-if-exists=.env --conditions=development src/index.ts`. Tests: `bash scripts/test-infra.sh up; eval "$(bash scripts/test-infra.sh env)"; npx vitest run <file>`. Local worker needs ALLOW_PRIVATE_SITE_CHECK_HOSTS=true for :4466 test site. Top-up: scripts/.local/dev-grant.mts <accountId> <units> (never stage; 1 article = 10000 units). Force content run: content_automations.nextRunAt in past.

## Growth autopilot + AI routing (deployed)
- autopilot/service.ts: goals, strategy + self-approve, roadmap, 48h low-risk approvals, weekly report, content autonomy. strategyBudget 1/tick, 20/day, pause on >=2 failures in 6h (c536d29).
- AI tiers (a7d6179, 7c63bd0): policy.ts, quality-gate.ts, `pnpm ai:cost`. Docs api/docs/ai-model-routing.md, seo-engine/full-automation.md.
- Not built: A2 connectors v2, A3 GitHub, A4 fix generators, A6 GEO, A7 rollback. Open: brand alias edge case. `agent.step` has no price in prod (blocks real model agent runs; owner item).
- Owner fix guide: GET /v1/projects/{id}/growth/tasks/guide?format=json|md|docx|pdf (prod OK). Delete user + one trial (api 867e747). Prod `trial:backfill` real run needs owner yes.
- v3 agency: LIVE prod 2026-11-15 (api 5f586a5 web 8756c12; rollback api 67b2b04 web 561e259). The playful-snuggling-magpie plan is the NEXT v3 implementation (real agents, marketplace), plan only, not started; do not touch it in SDK work.
- Growth v2.2/2.3 live 2026-11-12 (rollback api 6a23d0b web 6c6ec90). Growth Engine launch 2026-11-02 (all users beta free).
- ClickHouse: prod API reads ClickHouse since 2026-09-30, rollback READ_SOURCE=mongo. VPS CPU outage 2026-10-08 fixes noted; web SSR capacity still open.
- Email: prod on Gmail SMTP hit daily limit 2026-10-04; Resend move pending (docs/TODO.md).

## BYOTalk Live Chat in CMSKite (deployed 2026-11-18)
- Paid only (cap platform.live_chat). Tenant colls livechat_widgets/threads. Public /v1/public/livechat/{widgetId}/config|session; owner /v1/projects/{id}/livechat/*; webhook onChatEvent('livechat'). Install guide api/docs/livechat-install.md; public doc /docs/live-chat; landing #live-chat.
- Site chat deployed web f3bff4e (home + marketing, prod only). Widget lcw_01a1edf3... ON. Portfolio site needs own deploy (lcw_01a1ede7...).
- DONE local, NOT committed (owner review): widget UI D+F (soft hero + glass), launcherLabel/showLauncherLabel, visitor badge/sound/title/preview, owner title counter+sound (use-livechat-alert.ts), push+email throttle 5 min, pref livechat.message, GET livechat/unread + unreadMessages. Tests pass. Deploy api+web together; public/livechat.js rebuilt (esbuild bin).
- OWNER TODO: set BYOTalk webhook URL https://api.cmskite.com/webhooks/chat.
- The CMSKite widget will later consume SDK `chat.unread` (Phase 3: via `npm pack` tarball, never a committed `file:` dep; only after owner commits widget work).
- Prod migration live-chat-on-plans applied. Local entitlement override for owner account.

## Other pending/blocked
- GitHub OAuth connect live prod 2026-11-17; BLOCKER: github.com/login/oauth/authorize 404, @cmskite account hidden (spam flag), support ticket filed 2026-11-17. After unflag: github.com/cmskite + /apps/cmskite = 200, owner retries. Fallback: app under devicorn org. GitHub App ID 5707048.
- admin-v2: own git, branch admin-v2, Vite :3200, pushed 9ec51cc, NOT deployed. Android APK com.cmskite.admin.beta (`npm run apk`; rustup PATH + NDK 28.2.13676358 + JAVA 17). Push waits owner: add app in Firebase cmskite-6f194 + google-services.json; rebuild; test "Send test".
- mobile-v2 (cmskite-mobile main): all app edits only there; old app = tag archive/mobile-v1. Dev: .env.local pins 127.0.0.1; Metro API port 8787 beats shell env; hotspot IP 192.0.0.2 breaks dev client; simctl launch --initialUrl.
- Content strategy (SEO next-posts) approved 2026-10-07, execution paused. M1 data foundation deployed 2026-10-09 (GA4 property pending). M3 observation / backlinks L3 forced check: owner-run steps pending. Cookie-consent branch unmerged (tag archive/cookie-consent). E2E deferred to one pass at end (harness tag archive/e2e-harness).
- Prod build/proxy changes: test a prod build behind Caddy headers; next dev misses it.
- SSD /Volumes/Vishal_SSD may unmount mid-session: `ls /Volumes` if a build dies.
- Pre-existing unrelated: `pnpm check:scoping` flags api src/platform/admin/ai-activity.ts:79.

## Memory dir
/Users/vishalchaubey/.claude/projects/-Volumes-Vishal-SSD-devicorn-blog-saas-api/memory/ (MEMORY.md index auto-loaded). Update livechat-live.md at end of SDK work.

## Priority order after /clear
1. Finish BYOTalk SDK unread (Part 1, Flutter -> After Flutter list).
2. Do not start the v3 agency plan or any CMSKite deploy unless owner asks.
