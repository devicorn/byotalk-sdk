# byotalk

Chat SDK for [ByoTalk](https://byotalk.com): we run realtime delivery; your own database (PostgreSQL, MySQL/MariaDB, MongoDB, or any store behind an HTTPS endpoint) keeps the permanent record.

```bash
npm i byotalk
```

| Import | Runs in | What it is |
|---|---|---|
| `byotalk` | Browser, React Native, Node 22+ | Realtime client (≈ 13 KB gzip, loads no other package) |
| `byotalk/react-native` | React Native (bare + Expo) | App lifecycle, network changes, MMKV/AsyncStorage persistence |
| `byotalk/calls` | Browser | Voice and video calls (1:1 and group, screen share) on mediasoup-client |
| [`byotalk-react-native-calls`](packages/react-native-calls/) | React Native (bare + Expo) | A separate package: the same calls, with the native code, permissions, a video view and hooks |
| `byotalk/server` | Node 22+ | Token signing, REST client, webhook verification |
| `npx -p byotalk -p pg byotalk db migrate` | Node 22+ | Creates the ByoTalk tables in your PostgreSQL, MySQL/MariaDB or MongoDB (the driver, `pg`, `mysql2` or `mongodb`, is not installed with `byotalk`) |

## Quick start (development environment)

```ts
import { Chat } from "byotalk";

const chat = new Chat({ env: "env_dev_…", token: Chat.devToken("alice") });
await chat.connect();
const dm = await chat.conversations.direct("bob");
dm.on("message.new", (m) => console.log(m.senderId, m.text));
await dm.send({ text: "Hello Bob" });
```

## Production

```ts
// server
import { ChatServer } from "byotalk/server";
const chatServer = new ChatServer({ secretKey: process.env.BYOTALK_SECRET_KEY! });

app.get("/chat-token", requireLogin, async (req, res) => {
  await chatServer.users.upsert({ id: req.user.id, name: req.user.name });
  res.json({ token: chatServer.createToken(req.user.id, { expiresIn: "1h" }) });
});

// client
const chat = new Chat({
  env: "env_…",
  token: () => fetch("/chat-token").then((r) => r.json()).then((d) => d.token),
});
```

The SDK calls `token` again before the token expires, and when the server refuses it. Create a new token on every call: do not cache it.

Never put a secret key in client code.

## React Native

```bash
npm i byotalk              # React Native CLI
npx expo install byotalk   # Expo
```

```ts
import { createChat } from "byotalk/react-native";

const chat = createChat({ env: "env_…", token: getToken });
await chat.connect(); // also follows the app state; disconnect() stops that
```

There is nothing else to set up: no polyfill, no native code. Two optional packages are used when you install them:

- `@react-native-community/netinfo`: reconnects as soon as the network returns.
- `react-native-mmkv` or `@react-native-async-storage/async-storage`: unsent messages survive a restart. Pass `persistence: mmkvPersistence()` or `persistence: asyncStoragePersistence()`, both from `byotalk/react-native`.

`mmkvPersistence()` works with react-native-mmkv v2, v3 and v4, or pass your own instance: `mmkvPersistence(storage)`. On sign-out call `await chat.clearLocalData()` then `await chat.disconnect()`; create a new chat for the next user.

Voice and video: see [Calls in React Native](#calls-in-react-native).

## React hooks

`byotalk/react` works in React and React Native, from React 18.

```tsx
import { useConversation } from "byotalk/react";

function Room({ chat, id }) {
  const { messages, loading, hasOlder, send, retry, loadOlder, markRead } = useConversation(chat, id, { offline: true });
  // messages: oldest first, with the ones that are still being sent or have failed
  // send({ text: "Hi" }) shows at once, also without a connection; retry(message.clientMsgId) sends a failed one again
}
```

- `offline: true` keeps the newest 50 messages of a conversation on the device (`{ keep: 200 }` for more, up to 500). It uses the `persistence` of the chat: `localStoragePersistence()` in a browser, `mmkvPersistence()` or `asyncStoragePersistence()` in React Native. Without one, nothing outlives a restart.
- Pass `userId` to `createChat()` or `new Chat()` when you use `offline`. Then saved messages show before the first connection.
- The hook never marks messages as read. Call `markRead()` when the user sees them.
- `useConversations(chat)`, `useConnection(chat)` and `useUnread(chat)` give the chat list, the connection state and the unread counts. All hooks accept `null` while there is no chat yet.
- On sign-out, `await chat.clearLocalData()` deletes the saved messages too.

## Guarantees

- Delivery is **at least once**; the SDK de-duplicates by message id and `seq`.
- `send()` resolves when the server has stored the message. Network problems do not reject: the message stays
  `sending` and is retried after reconnect (with the same `clientMsgId`, so it is stored once). After 24 h it fails.
- After any interruption the SDK syncs: missed events are fetched by `seq`, in order.

## Unread counts

```ts
const stop = chat.unread.watch((u) => {
  badge.textContent = u.totalUnmuted ? String(u.totalUnmuted) : ""; // capped at 99
});
conversation.on("unread", (n) => console.log("unread in this conversation:", n));
```

`createChat({ unread: { preview: "sender" } })`: `"full"` puts sanitized message text in `u.latest.text`, `"sender"` (default) only the sender, `"none"` nothing. Rules and the shared test vectors are in [docs/unread.md](docs/unread.md).

## Attachments

```ts
const att = await dm.upload(file, { onProgress: (p) => console.log(p) }); // straight to storage, then verified
await dm.send({ text: "Invoice", attachments: [att] });
const { url, expiresAt } = await chat.attachments.url(att.id); // short-lived link (default 5 min, 60–3600 s)
```

Uploads go straight from the client to the environment's storage — ByoTalk's Cloudinary (Managed) or your own
Cloudinary account, S3-compatible bucket (AWS S3, Cloudflare R2, Google Cloud Storage, DigitalOcean Spaces, Wasabi,
Backblaze B2, MinIO) or Azure Blob container. The uploader follows the ticket from the server (multipart `POST` or
`PUT` with headers), so your code is the same for every provider. Browser uploads to your own bucket need a CORS
rule allowing `PUT` from your app's origin.

## Livestreams

```ts
const live = await chat.livestreams.create({ name: "Launch day" }); // you host it
const stream = await viewerChat.livestreams.join(live.id);          // viewers: not members
stream.on("message.new", render);
await stream.send({ text: "Hi!" });                                  // unless viewersCanSend is false
```

Viewers rejoin automatically after a reconnect. See the [livestream guide](https://docs.byotalk.com/livestream).

## Calls

```ts
import { CallClient } from "byotalk/calls";

const calls = new CallClient(chat); // chat: a connected Chat

// Callee: every device of the user rings
calls.on("incoming", async (call) => {
  call.on("ended", () => hideRinging()); // cancelled, missed, or answered on another device
  if (await askUser(`${call.info.createdBy} is calling`)) await call.accept();
  else await call.decline();
});

// Caller
const call = await calls.start(dm.id, { video: true }); // asks for camera + microphone first
call.on("participants", (people) => render(people));   // audioTrack, videoTrack, screenTrack, audioMuted, speaking, …
call.on("ended", (info) => console.log(info.endReason, info.durationSeconds));
await call.setMicrophoneEnabled(false);
await call.startScreenShare();
await call.leave(); // a 1:1 call ends for both
```

`call.presence` says who is there: `waiting` (nobody else has joined yet), `together` or `alone` (the others have left). It changes with the `participants` event. With `new CallClient(chat, { leaveWhenAlone: 40_000 })` this device hangs up when the others have been gone for 40 seconds. By default the call stays open.

Pass `{ signal }` to `calls.start` to cancel a call that is still starting, for example when its screen closes.

Media goes through ByoTalk's own media server (an SFU) and TURN server, encrypted in transit (DTLS-SRTP); calls are not end-to-end encrypted and are never recorded. Reconnection after network changes is automatic. `mediasoup-client` is loaded only by `byotalk/calls`; importing `byotalk` does not load it.

### Calls in React Native

```bash
npx expo install byotalk byotalk-react-native-calls   # Expo SDK 54 or later
npx expo run:ios                                      # or run:android; calls do not work in Expo Go
```

```tsx
import { CallVideo, createCalls, useCall, useCurrentCall } from "byotalk-react-native-calls";

const calls = createCalls(chat);      // once, after createChat()
const call = useCurrentCall(calls);   // in a component: incoming, outgoing or active call
const view = useCall(call);           // { state, info, participants, localMedia }
// <CallVideo participant={p} style={{ flex: 1 }} />
```

The package brings WebRTC, the camera and microphone permissions, a video view and hooks. The call API is the same as in the browser.

On Expo SDK 52 and 53, also install `react-native-webrtc`. With the React Native CLI:

```bash
npm i byotalk byotalk-react-native-calls react-native-webrtc
npx byotalk-react-native-calls   # adds the permissions to Info.plist and AndroidManifest.xml
cd ios && pod install
```

There is no CallKit, ConnectionService or VoIP push yet.

Tested: integration tests against the server, and real-Chromium tests (`pnpm test:browser`) including TURN relay. React Native chat and calls ran in an Expo 58 app and a React Native CLI 0.89 app, each on an iOS simulator and an Android emulator. Not yet verified: physical phones, Firefox, Safari, the hosted service.

Types: `CallClient`, `Call`, `CallInfo`, `Participant`, `CallState`, `CallStats` (exported from `byotalk/calls`); source in [`src/calls/`](src/calls/). Maintainers: the full API, states, events and errors are in `docs/09-SDK-DESIGN.md` §9 and the architecture and media protocol in `docs/19-CALLS.md` of the `byotalk-server` repository.

## AI agents

`byotalk/ai` runs in your backend and turns a user into an AI agent that answers chats and calls. Use any provider; your AI keys stay in your process.

```ts
import { ChatServer } from "byotalk/server";
import { createByotalkAgent } from "byotalk/ai";

const agent = createByotalkAgent({
  server: new ChatServer({ secretKey: process.env.BYOTALK_SECRET_KEY! }),
  userId: "ai_support",
  name: "Support",
  llm,                 // LangChain model, LangGraph graph, Vercel AI SDK model, { baseUrl, model, apiKey } or a function
  stt, tts,            // optional, for calls: Vercel AI SDK models, { baseUrl, model, apiKey } or functions
  instructions: "You help customers of Acme.",
  context: async ({ user }) => `Plan: ${await planOf(user.id)}`,
});
agent.on("error", (e) => console.error(e.code, e.message));
await agent.start();
```

- `llm` as `{ baseUrl, model, apiKey }` covers every OpenAI-compatible endpoint: OpenRouter, DeepSeek, GLM, Ollama, your own gateway. For OpenAI itself with `tools`, pass a Vercel AI SDK or LangChain model (Responses API).
- No speech-to-text provider? `stt: byotalkSTT(server, { language: "hi" })` from `byotalk/ai` uses the one that runs on the ByoTalk server, without another key. It hears one language at a time; `await server.speech.languages()` lists them, `hi` covers Hindi and Hinglish. A language set in the portal wins. Names and phone numbers are its weak side: let the agent repeat them, or use a provider of your own. `stt: [byotalkSTT(server, { language: "en" }), openai]` keeps a backup. `tts` and `llm` still need a provider.
- `llm`, `stt` and `tts` also take a list, such as `stt: [groq, openai]`. When one provider fails or hangs, the next one answers. The voice from the settings belongs to the first `tts`; give the others their own voice.
- Rules, voice and behaviour can be changed in the dashboard (**AI agents**) without a deploy. Dashboard rules have priority over `instructions` and `context`.
- Pauses, interruptions, background noise, several messages in a row, retries and duplicate events are handled for you.
- Calls that feel like a phone call need a quick first word. Give calls a fast model, or the same model with little reasoning, and something short to say when an answer takes longer:

  ```ts
  calls: {
    llm: fastModel,                       // default: `llm`
    filler: {                             // made in advance, plays at once, never the same twice in a row
      thinking: ["Hmm.", "Okay."],        // the answer takes longer than `afterMs`
      tool: ["Let me check that."],       // a tool starts and nothing was said yet
      afterMs: 1200,                      // default: 700
    },
  }
  ```
- When the caller says nothing, the agent asks twice whether they are still there and then hangs up, after 12 seconds each. Change it when people look at something during the call:

  ```ts
  calls: {
    silence: {
      checkInAfterMs: [15_000, 45_000],   // speaks up twice; [] never does
      hangUpAfterMs: 5 * 60_000,          // after the last check-in; false: never
      instructions: "Carry on with the next idea.",
    },
  }
  ```

- More options for calls, all off by default:

  ```ts
  calls: {
    history: 0,            // earlier chat messages the agent knows in a call, default 20
    transcript: true,      // write what was said into the chat after the call
    maxMinutes: 15,        // say goodbye and leave after this time
    endForAll: true,       // end the call for everybody when the agent leaves
    noise: "strict",       // for callers in loud places
    sttBackup: { afterMs: 2500, keepFirst: true }, // when the next provider in `stt` is asked
  }
  ```

  Run the agent on a server with a fast connection to your providers. `agent.on("call_turn", (t) => console.log(t.totalMs, t.answerMs, t.sttMs, t.thinkMs, t.speakMs))` shows which step makes callers wait. `totalMs` ends at the first sound, `answerMs` at the first sound of the answer itself: a filler hides a slow model from the first, not from the second. With a filler for tools, the model is told not to announce a tool itself.
- Speech recognition gets names and mixed languages right more often when it knows them. Fields for the provider go into `body`, and a list becomes repeated form fields: `stt: { baseUrl, model, apiKey, body: { keywords: ["ByoTalk"], languages: ["hi", "en"] } }`.
- `agent.pause(conversationId)` hands a conversation to a person; `agent.resume(conversationId)` gives it back.
- `agent.handleWebhook(rawBody, headers)` answers chat from a serverless function.
- [`examples/ai-support/`](examples/ai-support/) is a complete web app: chat, calls, customer context and a tool.
- Node.js 22 or newer. The framework packages are optional; install only what you use.

Tested with fake providers, and with real local models (Ollama, Whisper) in chat and in calls. Not yet verified: accounts of commercial providers, real phones, Safari and Firefox. Full guide: `/docs/ai` on the ByoTalk site.

## Bring your own database

The database drivers are optional peer dependencies, so web and mobile installs don't carry them; `npx -p` fetches the one the CLI needs. `--schema` is the Postgres schema, or the MySQL table / MongoDB collection prefix; the `_` separator is added for you (`--schema byotalk` gives `byotalk_messages`).

```bash
npx -p byotalk -p pg byotalk db migrate --url "$ADMIN_DATABASE_URL" --schema byotalk  # PostgreSQL
npx -p byotalk -p mysql2 byotalk db migrate --url "$ADMIN_DATABASE_URL"                # MySQL / MariaDB
npx -p byotalk -p mongodb byotalk db migrate --url "$ADMIN_DATABASE_URL"               # MongoDB (mongodb:// or mongodb+srv://)
npx byotalk db migrate --print-sql --engine postgres|mysql                             # review or run the SQL yourself (no driver)
```

| Engine | Creates | Writer |
|---|---|---|
| PostgreSQL 14+ | Schema `byotalk` | Role with `SELECT, INSERT, UPDATE` on the schema |
| MySQL 8.0+ / MariaDB 10.6+ | `byotalk_*` tables in the URL's database | User with `SELECT, INSERT, UPDATE` on those tables |
| MongoDB 6.0+ | `byotalk_*` collections + indexes in the URL's database | User with `find, insert, update` on those collections (on Atlas, create it in Database Access) |

No delete, no DDL. The admin URL never leaves your machine; the command prints a runtime connection string to
paste into the dashboard. The driver for your engine is an optional dependency (`npm i -D pg`, `mysql2` or
`mongodb` if it is missing).

Any other store (SQL Server, DynamoDB, Firestore, …): run an HTTPS endpoint that answers signed `ping`, `batch`
and `read` requests. See [`examples/http-sink/`](examples/http-sink/) for the contract and a working SQLite
version.

## Development

```bash
pnpm install
pnpm test               # unit
pnpm test:integration   # needs byotalk-server running (BYOTALK_API_URL / BYOTALK_RT_URL)
pnpm test:browser       # real-browser call tests: server with media node + local coturn running
pnpm build && pnpm size # bundle budget: core ≤ 25 KB gzip
pnpm sync-schema        # refresh the CLI's copy of byotalk-server/customer-schema
```

Releases: `pnpm changeset` for every user-visible change; merging the Changesets PR publishes to npm from CI.

MIT licence.
