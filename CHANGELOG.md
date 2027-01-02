# Changelog

## 0.14.0

The additions are optional. Without them your app behaves as before.

### Added

- AI agents: `byotalkSTT(server, { language })` from `byotalk/ai` uses ByoTalk's own speech-to-text for calls. You need no speech-to-text provider and no key for one. It knows 29 languages, such as English, Hindi with Hinglish, Spanish, Arabic, French, German, Portuguese, Japanese and Chinese. Your own provider works as before, and both can stand in one list.
- Server: `server.speech.transcribe(wav, { language })` and `server.speech.languages()`.

## 0.13.1

### Fixed

- AI agents: when a caller goes on talking after a short pause, the sound before the pause is not sent to speech to text again. Its text is kept and joined with the rest. Callers who pause often cost less, and the text of a long turn is ready sooner.

## 0.13.0

The additions are optional. Without the new options and imports your app behaves as before.

### Added

- React and React Native: hooks in `byotalk/react`. `useConversation` gives a chat screen its messages, the members who are typing, older pages, sending and retry. It fills the gap after a lost connection by itself. With `offline: true` it keeps the newest messages on the device and shows them at once, also without a connection. `useConversations`, `useConnection` and `useUnread` cover the chat list, the connection state and badges.
- `userId` for `new Chat()` and `createChat()`: tells the client who is signed in before the first connection, so messages can be shown and written offline right after a start. `clearLocalData()` also deletes the saved messages.
- Calls: `call.presence` says whether nobody else has joined yet (`waiting`), somebody is there (`together`) or everybody else has left (`alone`). `leaveWhenAlone` hangs up when the others have been gone for that many milliseconds.
- AI agents: `calls.history` sets how many earlier messages of the chat the agent knows in a call. With 0 every call starts fresh. The default stays 20.
- AI agents: `calls.transcript` writes what was said in a call into its chat. A function can change the lines first.
- AI agents: `calls.maxMinutes` lets the agent say goodbye and leave after that time. `calls.endForAll` ends the call for everybody when the agent leaves it.
- AI agents: `calls.noise: "strict"` for callers in loud places. The agent takes only clear voices for speech and drops text that the speech recognition made up from noise.
- AI agents: `calls.sttBackup` sets when the next speech to text provider of a list is asked, and whether the first one keeps its place after it was slow.
- Server: `server.calls.list()`, `get()` and `end()`.

### Changed

- AI agents: settings from the portal are loaded again at the start of each call, so a saved change counts for the next call. Before, a call could start with settings that were up to a minute old.

## 0.12.0

### Added

- AI agents: `calls.silence` decides what happens when a caller says nothing: when the agent checks in (`checkInAfterMs`), what it does then (`instructions`) and when it hangs up (`hangUpAfterMs`, or `false` for never). Before, it always asked twice whether the caller is still there and hung up after about 36 seconds, also when people only looked at something on their screen. Without the option nothing changes.

## 0.11.0

### Added

- AI agents: your own data on a chat answer. `chat.metadata` takes an object, or a function that gets the answer and returns one. A tool or your own model function adds to it with `ctx.setMetadata()`, for example the sources of the answer. It arrives in `message.metadata`, next to `ai: true`. Data that is larger than 4,096 bytes or nested more than 5 levels deep is left out and reported as an `error`; the answer is still sent.

### Changed

- AI agents: the agent asks the API about one user at a time to find out whether it is another agent, instead of loading the list of all agents. This works with any number of agents. If an environment has more than 100, update the package in every agent.

## 0.10.1

### Fixed

- AI agents: in chat, the model again sees what its tools returned earlier in the same conversation. Before, it could deny a booking it had made and book again. The last 8 results per person and conversation are kept for 24 hours in the memory of the agent process. Tools that must not run twice still need their own check.
- AI agents: a caller can interrupt the agent also when speech to text takes longer than about 1.8 s. Since 0.9.0 the agent took such words for noise and went on talking. It now waits up to 8 s while speech to text is still working, and 2.5 s as before otherwise.

## 0.10.0

### Added

- AI agents: `calls.filler` also takes `{ thinking, tool, afterMs }`. Short sounds such as "Hmm." cover a model that thinks, and "Let me check that." is said only when a tool really starts. A sentence or a list of sentences works as before.
- AI agents: `call_turn` has `answerMs`, the time until the caller hears the answer itself, and `filler`, which says that a filler was heard first. A turn in which the caller heard only a filler is reported with `answerMs: null`.
- AI agents: a list in the `body` of an OpenAI-compatible speech to text endpoint is sent as repeated form fields (`keywords[]`, `languages[]`). With `languages`, the single `language` is left out, because such models refuse both.

### Changed

- AI agents: `thinkMs` and `speakMs` of `call_turn` describe the answer, not the filler before it. `call_turn` is now sent when the answer is heard.
- AI agents: with several fillers, the next one is picked at random, but never the one that was said last.
- AI agents: with a filler for tools, the model is told not to announce a tool itself, and a sentence that it still writes right before a tool is left out. Callers heard both sentences.
- AI agents: on calls the model is told to react to what the caller said, to vary how it begins, and to ask only about the part that was unclear.

### Fixed

- AI agents: fillers are no longer part of what the model remembers of the call. It took them for its own words and began to write "One moment, please." itself. `call_ended` still has them in the transcript.

## 0.9.0

### Changed

- AI agents: the greeting plays as soon as the caller can hear it. It is made when the agent starts, and again while a call connects if the settings changed. Each start of an agent with `stt` and `tts` therefore makes a few short text to speech requests: the greeting, the fallback sentence and the fillers.
- AI agents: a sentence that is clearly finished is answered after a pause of 450 ms instead of 600 ms. **Pause before answering** (`pauseMs`) still sets one pause for both. Sentences that end in a number wait for the full pause, because more digits may follow.
- AI agents: speech to text starts earlier in the pause, and dashboard settings that are being refreshed no longer delay a call.

### Fixed

- AI agents: clicks, knocks and other short sounds no longer delay an answer or stop the agent while it talks. The agent now stops after 400 ms of sound instead of 250 ms (`interruptions: "high"`: 200 ms instead of 150 ms).
- AI agents: where noise stopped the agent before, it takes more sound to stop it again, until the caller says something.
- AI agents: a sound without words holds an answer back for 2.5 s at most, instead of 4 s.

## 0.8.2

### Fixed

- AI agents: a call no longer ends the whole agent process with "ReadableStream is already closed". Node threw this error, which nobody could catch, when a speech to text upload started just as it was cancelled, for example because the caller went on talking.
- AI agents: `filler` is no longer said before "Are you still there?" and the goodbye on a silent call. Nobody asked anything at that moment.

## 0.8.1

The npm package `byotalk` 0.8.0 was built before the changes below were merged, so npm gets them with this version. The git tag `v0.8.0`, which the Kotlin, Swift and Dart packages are installed from, already contains them.

### Added

- Calls: `calls.dispose()` hangs up and stops listening, for apps that create more than one `CallClient`.

### Fixed

- Tokens: `connect()` rejects with the real reason, such as `token_invalid`, instead of a general "Connection failed".
- Tokens: the Kotlin, Swift and Dart SDKs now recover from a refused token and a failing `token` function like the JavaScript SDK does since 0.7.0.
- Server SDK: TypeScript projects without `@types/node` compile. `webhooks.verify()` takes any `Uint8Array`, and says so when it gets the parsed JSON instead of the raw body.
- TypeScript projects with the older `moduleResolution: "node"` find `byotalk/server` and `byotalk/ai`.
- Messages of one conversation are sent one after the other, so they keep their order when one has to be tried again.
- Unsent messages are shown again after the app restarts, with their attachments. A message that got a temporary server error is tried again without waiting for the next reconnect.
- Signing out: unsent messages are never sent as the next user. A `send()` that was still waiting rejects with the code `signed_out`.
- `disconnect()` ends a `connect()` that is still waiting, which rejects with the code `disconnected`, and stops all retries.
- Conversation list: a message that arrives while the list loads no longer disappears from it, and an old event no longer replaces a newer last message.
- Calls: two quick taps on the answer button join once. `chat.disconnect()` hangs up and releases the camera and microphone, also while a call is starting.
- AI agents: `stop()` during the start stops the agent.
- AI agents: a reply that the LLM endpoint cuts off is an `llm_failed` error, so the next provider answers. Before, the half reply was sent as complete.
- AI agents: when the server is unreachable in the middle of a long answer, the agent sends the rest afterwards, without asking the LLM again or repeating a part.
- AI agents: a tool that returns a `BigInt` or a circular object no longer ends the turn.
- CLI: a MongoDB URL without a database name is refused with a clear message, and the printed connection string signs the writer in with the right `authSource`.
- Kotlin, Swift and Dart: a `token` function or a handshake that never finishes times out and is tried again.
- Kotlin, Swift and Dart: after a reconnect all missed messages are loaded, also when there are many. Conversations that the user left meanwhile disappear from the list. A sync that fails is tried again and no longer drops the connection.
- Kotlin, Swift and Dart: unsent messages keep their order, survive a restart when storage is set, and `retry()` never sends one twice.
- Kotlin, Swift and Dart: after a change of user nothing of the previous user is shown or sent.
- Swift: a `Conversation` that outlives its `Chat` no longer crashes the app.

## 0.8.0

### Added

- AI agents: `calls.llm` sets a model for calls only, so that chat can keep a slower and more thorough one.
- AI agents: `calls.filler` is said when an answer takes longer than 0.7 seconds, for example "One moment, please." It is made in advance and plays at once.
- AI agents: the `call_turn` event tells how long each step of an answer took: listening, speech to text, thinking and speaking. It contains nothing that was said.

### Changed

- AI agents: with a list of `stt` providers, the next one also starts when the first has not answered after 1.2 seconds, and the first answer is used. A slow provider can therefore cause a second, billed request. A provider that fails again and again is left alone for longer, up to 5 minutes.
- AI agents: the greeting is made once and then plays at once in later calls.
- AI agents: answers in calls are shorter by default.

### Fixed

- AI agents: steady background noise, such as a fan or traffic, no longer counts as a caller who never stops talking. Before, the agent could stay silent for the whole call, greeting included. An answer now waits at most 4 seconds for a sound without words.
- AI agents: text that speech recognition invents for silence or noise is ignored.
- AI agents: when a voice returns silent audio for a short word, the agent asks again. Silence before the first word is cut.
- AI agents: during a call the agent remembers what its tools returned, so it does not look up the same thing again.

## 0.7.0

Released together with `byotalk-react-native-calls` 0.2.0, which needs this version.

### Added

- Calls: `calls.start(conversationId, { signal })`. Aborting the signal cancels a call that is still starting: the camera and microphone are released, the other side stops ringing, and `start()` rejects with the code `cancelled`.
- React Native calls: sound output is built in. `useCallAudio()` gives the current output and the ones to choose from (loudspeaker, earpiece, wired, Bluetooth), and `setAudioRoute()` works outside React. Headsets are used when they connect, the screen goes dark at the ear and stays on during video. Apps can remove `react-native-incall-manager`, or keep it with `createCalls(chat, { audio: "off" })`.
- React Native calls: `backgroundAudio` in the config plugin now also works on Android, with a foreground service and a notification.
- AI agents: `llm`, `stt` and `tts` also take a list. When the first provider fails, hangs or returns nothing, the next one answers in the same turn. A provider that failed is tried last for 30 seconds, or 60 seconds after a rate limit. Each switch is reported as an `error` event.

### Changed

- React Native calls: a voice call without a headset now plays in the earpiece, like a phone call. Before, Android used the loudspeaker. `createCalls(chat, { audio: "speaker" })` brings that back.
- React Native calls: Expo apps that already set `backgroundAudio: true` get two Android permissions and a service with the next prebuild. Google Play asks for a declaration for them.

### Fixed

- Calls: two quick taps on a call button give one call, not a second one that is left open.
- Calls: hanging up while the microphone prompt is open, or while the media server connects, ends the call at once. A denied microphone leaves an incoming call ringing, so it can be answered again.
- Calls: a call that does not connect within a minute ends with the error `timeout`, instead of trying for ever.
- Calls: after a network change (Wi-Fi to mobile data) the media connection is renewed as soon as the chat socket is back.
- Calls: a microphone or camera that stops by itself, such as an unplugged headset, is replaced by the default one. If there is none, it shows as off, and turning it on tries again.
- Calls: an old status that arrives late does not bring an ended call back.
- Chat: a connection that is open but dead is noticed within 5 seconds when the app comes back or the network changes. A connection attempt that never finishes is given up after 15 seconds.
- Chat: requests, token providers and uploads no longer wait for ever. An HTTP attempt ends after 30 seconds and is tried again where that is safe. A login page of a public Wi-Fi counts as an error, not as an empty answer.
- Chat: missed messages are fetched again with growing pauses until they are complete, also after errors. Before, a failed fetch could leave a gap until the next live message.
- Chat: when the history has to be reloaded, the messages on screen stay until the new ones are there. The conversation name, metadata and member roles are updated too.
- Chat: scrolling back past 500 messages works. Before, the oldest messages were dropped as soon as they were loaded. The new `conversation.hasOlder` tells if there are more.
- Chat: `markRead()` goes over HTTP when the socket drops before the answer, so the unread badge does not come back.
- Chat: signing in as another user clears the data of the one before.
- Chat: an error in one of your listeners is written to the console. It no longer stops the other listeners or the sync.
- Chat: a full or broken local storage no longer stops sending and receiving.
- Calls in React Native: the chat connection stays open in the background while a call runs.
- Server SDK: requests time out after 30 seconds and are tried again where that is safe, without sending a message twice. A webhook with an invalid timestamp is rejected.
- AI agents: a group whose only members are the agent and one person now works like a direct conversation. The agent answers every message, greets on calls and answers its calls without `calls.groups`. Before, it stayed silent on such calls until somebody said its name, which apps that make one group per topic hit on every call.
- AI agents: when speech to text answers 429, the agent no longer asks again at once. For the next minute it sends one request per turn instead of also transcribing during pauses, so calls recover sooner on providers with low limits.
- Tokens: when the server refuses a token, the SDK asks the `token` function for a new one and no longer accepts the refused one again. A function that keeps returning the same token now gives a clear `token_invalid` error.
- Tokens: a `token` function that fails for a moment, such as a network error, no longer ends the connection for good. The SDK tries again with backoff.
- Tokens: a device clock that runs ahead no longer makes a fresh token look expired, and short tokens no longer cause a refresh loop.


## 0.6.0

### Added

- `byotalk-react-native-calls`, a new package for calls in React Native. It brings WebRTC, the camera and microphone permissions (Expo config plugin, or one command for the React Native CLI), `createCalls`, `CallVideo`, `useCall` and `useCurrentCall`.
- The Kotlin SDK can be installed from JitPack, and the Swift package by version.

### Changed

- React Native needs no polyfill: `createChat()` works without `react-native-get-random-values`. Apps that already import it can keep it.
- `mediasoup-client` is installed with `byotalk`, so `byotalk/calls` needs no extra package. The core client still does not load it. It stays on 3.24.x: newer releases use syntax that the default Babel setup of React Native CLI apps cannot read.

### Fixed

- React Native: Metro could not see the optional packages in the built files, so `mmkvPersistence()`, `asyncStoragePersistence()` and NetInfo support could fail to find a package that was installed.
- React Native CLI apps: requests no longer use React Native's own `URL` and `URLSearchParams`. Before React Native 0.80 they throw "not implemented", which stopped chat and calls in apps without a URL polyfill. Expo apps were not affected.

## 0.5.0

### Added

- `byotalk/ai`: `createByotalkAgent` turns a user into an AI agent that answers chats and calls from your backend. `llm`, `stt` and `tts` take any provider or framework; your AI keys stay in your process. Needs Node.js 22 and a ByoTalk server with AI agents. See `/docs/ai` on the ByoTalk site and `examples/ai-support`.
- New dependency `@evan/opus` (WebAssembly), used only by `byotalk/ai`. The browser bundles do not include it.

### Fixed

- `byotalk db migrate` for MySQL now checks that the TLS certificate belongs to the host, as the ByoTalk server already does. If you connect through a tunnel or an IP address that the certificate does not name, use `ssl-mode=REQUIRED` for that command.
- `byotalk db migrate` works again with `ssl-mode=DISABLED` (local MySQL 8) on current `mysql2` versions.

## 0.4.0

### Added

- `chat.unread`: one source of truth for unread counts. `get()`, `subscribe(cb)` and `watch(cb)` give `{ total, totalUnmuted, conversations, byConversation, latest, capped, stale }`. Counts are capped at 99, never count your own messages, ignore replays and late receipts (every input is guarded by `seq`), and follow mute. The first `watch` runs one baseline sync; after a reconnect a watched badge is confirmed again.
- `conversation.on("unread")` and `ChatOptions.unread = { preview: "full" | "sender" | "none", persistPreview }`. The default preview is `sender` (no message text).
- Counts are cached in persistence as a display cache only (`stale` until the server confirms).
- `formatBadge`, `sanitizePreview`, `UNREAD_CAP` exports.
- Shared behaviour vectors in `test/vectors/unread.json` for all SDK ports. See `docs/unread.md`.
- Native: Swift, Kotlin and Dart get unread count parity (`chat.unread`, `conversation.unreadCount`, `formatBadge`, same vectors). No notifier and no push registration on native.

### Fixed

- A full sync now drops conversations the server no longer lists.
- A stale sync reply can no longer bring back a count after a local read.

## 0.3.1

### Fixed

- A tokenProvider that fails while reconnecting (offline, 5xx) no longer ends the connection: it is retried with backoff. Only an explicit authentication error sets the state to `failed`.
- A failed catch-up of a conversation no longer causes an unhandled rejection; held live events are retried with backoff.
- A `message.send` that times out on an open socket is resent with backoff (same `clientMsgId`) instead of waiting for the next reconnect.
- `unreadCount` is no longer counted twice after a reconnect.
- The state no longer becomes `connected` when the socket dropped during the post-hello sync.
- `reconnectNow()` while a connection attempt is under way no longer opens a second socket; `failed` removes the online/pagehide listeners.
- A `tokenProvider` that returns a secret key (`sk_`) is rejected, like a secret key passed as `token`.
- `exports`: the `require` condition now points at the `.d.cts` typings.

## 0.3.0

### Added

- **Livestreams: `chat.livestreams.create()`, `join(id)`, `leave(id)`, `viewers(id)`.** A livestream has hosts (its members) and any number of viewers who are not members. `join()` returns a conversation whose messages arrive live; viewers can send unless the channel is read-only (`viewersCanSend: false`). The watch is renewed after every reconnect and missed messages are fetched. Server: `chatServer.conversations.create({ type: "livestream", … })` and `update(id, { viewersCanSend })`.
- **Native SDKs in this repository:** Swift (`Package.swift` at the root, sources in `swift/`), Kotlin for Android and the JVM (`android/`) and Dart for Flutter (`flutter/`). Chat only; calls stay in the web and React Native SDKs.
- **Semantic search: `chat.search(query, { conversationId?, limit? })`** returns `SearchHit[]` (`{ message, score }`), best match first, from the conversations the user is a member of (livestreams are excluded). `limit` is 1–50, default 20. Search must be enabled for the environment (Dashboard → Storage → Semantic search); otherwise it throws `ChatError` with code `search_disabled`.
- **`chatServer.search({ query, userId?, conversationId?, limit? })`** for your backend. Pass `userId` to search as that user, `conversationId` for one conversation, or both. One of them is required.
- **CLI: `--search <dimensions>`** creates the semantic search table (pgvector `message_embeddings`, HNSW index) with `db migrate`, PostgreSQL only: `npx byotalk db migrate --print-sql --engine postgres --search 1536`. The writer may read, insert, update and delete that one table. `CREATE EXTENSION vector` needs a superuser or your provider's admin role.

## 0.2.0

### Breaking

- **Database drivers are no longer installed with `byotalk`.** `pg`, `mysql2` and `mongodb` were optional dependencies, so npm installed them in every web and mobile app. They are now optional peer dependencies used only by the CLI. Run the CLI with the driver it needs: `npx -p byotalk -p pg byotalk db migrate --url …` (or `mysql2`, `mongodb`). `--print-sql` needs no driver. If the driver is missing, the CLI says which one to add.
- **`createChat()` and `new Chat()` throw when `crypto.getRandomValues` is missing.** Message ids (`clientMsgId`) are UUIDs, and Hermes has no Web Crypto. Before, the first send crashed. Now construction fails with an error that names the polyfill. Install `react-native-get-random-values` and import it first in your entry file.

### Fixes

- **React Native: `mmkvPersistence()` works with react-native-mmkv v4.** v4 replaced `new MMKV()` with `createMMKV()` and renamed `delete` to `remove`. Both shapes are detected, and v2/v3 keep working. You can also pass your own instance: `mmkvPersistence(storage)`.
- **React Native: `createChat()` no longer leaks AppState and NetInfo listeners.** It now adds them on `connect()` and removes them on `disconnect()`. Before, each sign-out and sign-in left one listener of each behind.
- **`conversations.watch()` summaries follow metadata changes.** `conversation.updated` now updates `metadata` as well as `name` in `ConversationSummary`. Before, metadata was only refreshed on a full reload.

### Added

- **`conversation.hasOlder`** says whether the server has messages older than the oldest one loaded. It is set by the first page and updated by `loadOlder()` and resync. Use it instead of guessing from `oldestSeq > 1`.
- **`chatServer.messages.send()` types `clientMsgId` as a UUID**, the format the server requires (anything else is refused with 400).
- **CLI: a note when `--schema` ends in `_`.** The separator is added for you, so `--schema byotalk` gives `byotalk_messages`. The value is still used as given, so existing installs are unchanged.
