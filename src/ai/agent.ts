// The public API of `byotalk/ai` (docs/20-AI.md §4): one AI user that answers messages and calls.
import { randomUUID } from "node:crypto";
import type { CallInfo, MediaGrant } from "../calls/types.js";
import { AuthManager } from "../core/auth.js";
import type { ServerMessage } from "../core/conversation.js";
import { RestClient } from "../core/rest.js";
import { Transport, type WebSocketCtor } from "../core/transport.js";
import { Emitter, path } from "../core/util.js";
import { SDK_VERSION } from "../core/version.js";
import type { ChatServer } from "../server/index.js";
import { CallLink } from "./call.js";
import { type EditTranscript, saveCall } from "./call-log.js";
import { ChatEngine, type ChatOptions, isGroup, PAUSED, retry, transient, wait } from "./chat.js";
import { resolveLLMs, resolveSTTs, resolveTTSs } from "./fallback.js";
import { cleanName, type ContextSource, Mind } from "./mind.js";
import { loadOpus } from "./opus.js";
import type { VoiceDetector } from "./turns.js";
import { AgentError, type AgentSettings, type AgentTool, type AgentUser, type LLM, type SpeechToText, type STT, type STTBackup, type TextToSpeech, type TTS, type Voice } from "./types.js";
import { type Filler, type SilenceOptions, SoundCache, type TranscriptEntry, type TurnTiming, VoiceSession, fillersOf } from "./voice.js";

export interface CallOptions {
  /**
   * Also answer calls in group conversations. The agent speaks there only when somebody says its name. Default false.
   * A group of the agent and one person counts as one-to-one: its calls are answered either way.
   */
  groups?: boolean;
  /** More calls than this are left to other processes. Default 20. */
  maxConcurrent?: number;
  /** Replaces the built-in detection of speech, for example with a neural model. */
  detector?: () => VoiceDetector;
  /**
   * For callers in loud places. With `"strict"` the agent takes only clear voices for speech and drops text that the speech
   * recognition made up from noise: taps, wind and people in the background interrupt it less often. It does not hear
   * whispering then. Default `"normal"`.
   */
  noise?: "normal" | "strict";
  /** With several providers in `stt`: when the next one is asked. By default when one fails or takes longer than 1.2 seconds. */
  sttBackup?: STTBackup;
  /**
   * The model for calls, when it should not be the one for chat. On a call the first words must come within a second or two,
   * so use a fast model here, or the same model with little or no reasoning. Default: `llm`.
   */
  llm?: LLM | LLM[];
  /**
   * Said when an answer takes longer than 0.7 seconds and nothing was said yet, for example "One moment, please."
   * Of several, never the same one twice in a row: `["Okay.", "Let me see."]`. They are made when a call starts, so they play at once.
   *
   * People say different things while they think and while they look something up. Separate the two, so that callers do not
   * hear "One moment" before every answer: `{ thinking: ["Hmm.", "Okay."], tool: "Let me check that.", afterMs: 1200 }`.
   */
  filler?: Filler;
  /**
   * What happens when the caller says nothing. By default the agent asks twice whether they are still there and then hangs up,
   * after 12 seconds each. Give people more time when they look at something during the call:
   * `{ checkInAfterMs: [15_000, 45_000], hangUpAfterMs: 5 * 60_000 }`. In groups the agent stays quiet.
   */
  silence?: SilenceOptions;
  /**
   * How many earlier messages of the chat the agent knows when it answers a call, from 0 to 100. With 0 every call starts fresh.
   * Default 20. The portal can change it.
   */
  history?: number;
  /**
   * After a call, writes what was said into its chat: each line as a message of the person who said it, with
   * `{ ai: true, callId, at }` in its metadata. So people can read the call later, and the agent knows about it in the chat.
   * No agent answers these messages. A function gets the lines first and returns the ones to write, for example translated.
   * Default false. The portal can change it. With several agents in one call, turn it on for one of them.
   */
  transcript?: boolean | EditTranscript;
  /** The agent says goodbye and leaves the call after this many minutes. Default: no limit. The portal can change it. */
  maxMinutes?: number;
  /**
   * End the call for everybody when the agent leaves it, also when it lost the connection for good. For calls that make no
   * sense without the agent. Default false: a group call goes on without it.
   */
  endForAll?: boolean;
}

export interface AgentOptions {
  /** The `ChatServer` of your backend. The agent needs its secret key, so it must run on a server. */
  server: ChatServer;
  /** The user the agent speaks as. Created if it does not exist. */
  userId: string;
  /** Shown to users, and the name the agent answers to in groups. Default: the name of the existing user. */
  name?: string;
  imageUrl?: string;
  /**
   * Any model: LangChain, LangGraph, Vercel AI SDK, an OpenAI-compatible endpoint, or a function.
   * `llm`, `stt` and `tts` also take a list: when the first provider fails or hangs, the next one answers.
   */
  llm: LLM | LLM[];
  /** Speech recognition. Calls need `stt` and `tts`. */
  stt?: STT | STT[];
  /** In a list, the voice of the settings belongs to the first provider. The others use their own. */
  tts?: TTS | TTS[];
  /** The voices people can choose from in the portal. */
  voices?: Voice[];
  /** What the agent is for and how it behaves. Rules set in the portal have priority. */
  instructions?: string;
  /** What the agent should know right now, computed for every answer: plan, orders, open tickets. */
  context?: ContextSource;
  /** What the agent can do. Not for LangGraph graphs and LangChain agents, which have their own tools. */
  tools?: AgentTool[];
  /** Defaults for settings the portal leaves empty. */
  settings?: Partial<AgentSettings>;
  chat?: ChatOptions;
  calls?: CallOptions;
  /** Needed with a self-hosted server. Default `wss://rt.byotalk.com`. */
  realtimeUrl?: string;
  WebSocket?: WebSocketCtor;
}

export interface EndedCall {
  callId: string;
  conversationId: string;
  user: AgentUser;
  transcript: TranscriptEntry[];
}

export interface AgentEvents {
  /** A provider, a tool or the connection failed. The agent carries on. */
  error: (e: AgentError) => void;
  call_started: (c: { callId: string; conversationId: string; user: AgentUser }) => void;
  call_ended: (c: EndedCall) => void;
  /** The agent began to answer in a call. Shows which step makes callers wait. Contains nothing that was said. */
  call_turn: (t: TurnTiming & { callId: string; conversationId: string; user: AgentUser }) => void;
}

const API = "https://api.byotalk.com";
const REALTIME = "wss://rt.byotalk.com";
const HEARTBEAT_MS = 60_000;
const CALL_HISTORY = 20;
/** When the agent stops: for the transcripts of its last calls. */
const CLOSING_MS = 10_000;
const DAY_MS = 86_400_000;
const CALL_CLAIM_SECONDS = 15;
const CLAIM_POLL_MS = 2_000;
/** Longer than a call rings. */
const CLAIM_WAIT_MS = 60_000;
const RETRY_MS = [500, 1_000, 2_000, 4_000];

export class ByotalkAgent {
  private readonly emitter = new Emitter();
  private readonly mind: Mind;
  private readonly chat: ChatEngine;
  private readonly stt: SpeechToText | null;
  private readonly tts: TextToSpeech | null;
  private readonly llmName: string;
  private readonly auth: AuthManager;
  private readonly WS: WebSocketCtor | undefined;
  private readonly links = new Map<string, CallLink>();
  /** Calls already looked at: every change of a call arrives as a new event. */
  private readonly considered = new Set<string>();
  /** Calls being answered. Aborted when the call does not ring any more, or the agent stops. */
  private readonly ringing = new Map<string, AbortController>();
  private readonly answering = new Set<Promise<void>>();
  /** What is left to do for calls that are over. */
  private readonly closing = new Set<Promise<void>>();
  /** Calls that count for `maxConcurrent`, from before the agent joins until they end. */
  private readonly slots = new Set<string>();
  private full = false;
  /** Timers that keep the claims of this process. */
  private readonly claims = new Map<string, ReturnType<typeof setInterval>>();
  private readonly owner = randomUUID();
  private name: string;
  private rest: RestClient | null = null;
  private transport: Transport | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private starting: Promise<void> | null = null;
  private wasOpen = false;
  private readonly sounds = new SoundCache();
  private warming: VoiceSession | null = null;
  private registeredAt = 0;
  private registering: Promise<unknown> | null = null;
  private stopping = false;
  /** Ends a connect() that still waits for the server. */
  private abortConnect: ((e: AgentError) => void) | null = null;

  constructor(private readonly o: AgentOptions) {
    const invalid = (message: string) => new AgentError("invalid_config", message);
    if (typeof (o.server as Partial<ChatServer> | undefined)?.createToken !== "function") throw invalid("`server` must be a ChatServer from byotalk/server");
    if (!o.userId) throw invalid("`userId` is missing");
    if (!!o.stt !== !!o.tts) throw invalid("Calls need both `stt` and `tts`");
    if (!o.realtimeUrl && o.server.baseUrl !== API) throw invalid("`realtimeUrl` is needed when the ChatServer has its own `baseUrl`");
    const onError = (e: AgentError) => this.report(e);
    const brain = resolveLLMs(o.llm, onError);
    if (o.tools?.length && !brain.tools) throw invalid("This model runs its own tools. Add your tools to the graph or agent instead of `tools`");
    const callBrain = o.calls && o.calls.llm ? resolveLLMs(o.calls.llm, onError) : brain;
    if (o.tools?.length && !callBrain.tools) throw invalid("The model in `calls.llm` runs its own tools. Add your tools to the graph or agent instead of `tools`");
    this.llmName = brain.name;
    this.stt = o.stt ? resolveSTTs(o.stt, onError, o.calls ? o.calls.sttBackup : undefined) : null;
    this.tts = o.tts ? resolveTTSs(o.tts, onError) : null;
    this.WS = o.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    this.name = o.name ?? o.userId;
    this.auth = new AuthManager(async () => o.server.createToken(o.userId, { expiresIn: 3600 }));
    const name = () => cleanName(this.name, o.userId);
    this.mind = new Mind({
      server: o.server,
      agentId: o.userId,
      name,
      brain,
      callBrain,
      tools: o.tools ?? [],
      instructions: o.instructions ?? "",
      context: o.context,
      settings: {
        callHistory: o.calls?.history ?? null,
        callTranscript: o.calls?.transcript === undefined ? null : !!o.calls.transcript,
        maxCallMinutes: o.calls?.maxMinutes ?? null,
        ...o.settings,
      },
      voices: new Set((o.voices ?? []).map((v) => v.id)),
      toolFiller: !!o.calls && fillersOf(o.calls.filler).tool.length > 0,
      onError,
    });
    this.chat = new ChatEngine({
      groups: o.chat?.groups ?? "mention",
      collectMs: o.chat?.collectMs ?? 1_000,
      historyLimit: Math.min(100, Math.max(1, o.chat?.historyLimit ?? 30)),
      catchUpMinutes: o.chat?.catchUpMinutes ?? 5,
      ...(o.chat?.metadata ? { metadata: o.chat.metadata } : {}),
      server: o.server,
      agentId: o.userId,
      name,
      mind: this.mind,
      typing: (cid, typing) => this.transport?.send("typing", { cid, state: typing ? "start" : "stop" }),
      markRead: async (cid, seq, env) => {
        const rest = this.rest ?? (env ? new RestClient(o.server.baseUrl, env, this.auth) : null);
        await rest?.request("POST", path`/v1/conversations/${cid}/read`, { body: { seq }, idempotent: true });
      },
      onError,
    });
  }

  on<E extends keyof AgentEvents>(event: E, cb: AgentEvents[E]): () => void {
    return this.emitter.on(event, cb as (...a: unknown[]) => void);
  }

  /** Connects and begins to answer. Fails when the setup is wrong; later problems go to `on("error")`. */
  start(): Promise<void> {
    this.starting ??= this.connect().catch(async (e: unknown) => {
      this.disconnect();
      this.starting = null;
      throw e;
    });
    return this.starting;
  }

  /** Stops answering. Chat answers and calls in progress get up to `graceMs` to finish. Then create a new agent to start again. */
  async stop(o: { graceMs?: number } = {}): Promise<void> {
    const graceMs = o.graceMs ?? 10_000;
    this.stopping = true;
    this.warming?.stop();
    // Calls not answered yet go to another process.
    for (const c of this.ringing.values()) c.abort();
    this.abortConnect?.(this.stopped());
    await this.starting?.catch(() => {});
    let timer!: ReturnType<typeof setTimeout>;
    const late = new Promise<void>((r) => (timer = setTimeout(r, graceMs)));
    await Promise.all([this.chat.stop(graceMs), Promise.race([Promise.all(this.answering).then(() => Promise.all([...this.links.values()].map((l) => l.done))), late])]);
    clearTimeout(timer);
    await Promise.all([...this.links.values()].map((l) => l.hangUp()));
    const enough = new Promise<void>((r) => (timer = setTimeout(r, CLOSING_MS)));
    await Promise.race([Promise.all(this.closing), enough]);
    clearTimeout(timer);
    this.disconnect();
  }

  /** A person takes over this conversation: the agent stops answering until `resume`. */
  pause(conversationId: string): Promise<void> {
    return this.chat.pause(conversationId, true);
  }

  resume(conversationId: string): Promise<void> {
    return this.chat.pause(conversationId, false);
  }

  /**
   * Answers chat from a ByoTalk webhook, without `start()`: for serverless functions. Resolves after the answer
   * was sent. Other events are ignored. Calls need a running process and `start()`.
   */
  async handleWebhook(rawBody: string | Uint8Array, headers: Parameters<ChatServer["webhooks"]["verify"]>[1]): Promise<void> {
    const event = this.o.server.webhooks.verify(rawBody as string, headers);
    if (event.type !== "message.created") return;
    const { conversationId, message } = event.data as { conversationId: string; message: ServerMessage };
    if (message.senderId === this.o.userId) return;
    // Without a heartbeat, the portal shows the agent as online while messages arrive.
    if (!this.transport && Date.now() - this.registeredAt > HEARTBEAT_MS) {
      this.registering ??= (async () => {
        if (!this.registeredAt) await this.ensureUser();
        await this.register();
      })().finally(() => (this.registering = null));
      await this.registering;
    }
    await this.chat.handle(conversationId, message, event.env);
  }

  // ---------------------------------------------------------------- connection

  private async connect(): Promise<void> {
    const { server, userId } = this.o;
    if (this.stopping) throw this.stopped();
    if (!this.WS) throw new AgentError("invalid_config", "This runtime has no WebSocket. Use Node.js 22 or newer, or pass `WebSocket`");
    await this.ensureUser();
    if (this.stopping) throw this.stopped();
    const { env } = await this.register();
    if (this.stopping) throw this.stopped();
    const auth = this.auth;
    this.rest = new RestClient(server.baseUrl, env, auth);
    const transport = new Transport({ realtimeUrl: this.o.realtimeUrl ?? REALTIME, env, sdk: `byotalk-ai/${SDK_VERSION}`, auth, WebSocket: this.WS });
    this.transport = transport;
    transport.on("frame", (f: { t: string; e?: string; cid?: string; d?: Record<string, unknown> }) => this.onFrame(f));
    await new Promise<void>((resolve, reject) => {
      this.abortConnect = reject;
      transport.on("hello", () => {
        this.wasOpen = true;
        resolve();
        void this.catchUp();
      });
      transport.on("state", (s: string) => {
        if (s !== "failed") return;
        const e = new AgentError("internal", `The connection to ByoTalk was refused for the user "${userId}"`);
        if (this.wasOpen) this.report(e);
        else reject(e);
      });
      transport.start();
    }).finally(() => (this.abortConnect = null));
    if (this.stopping) throw this.stopped();
    this.warmUp();
    this.heartbeat = setInterval(() => {
      if (!transport.isOpen) return;
      void this.register().catch((e: unknown) => this.report(new AgentError("internal", "The agent could not report that it is online", { cause: e })));
      // Picks up what another process left behind when it died.
      void this.catchUp();
    }, HEARTBEAT_MS);
  }

  /** Loads the audio codec and makes the greeting now, so that the first call does not wait for them. */
  private warmUp(): void {
    const { stt, tts, mind } = this;
    if (!stt || !tts || this.warming) return;
    void loadOpus().catch(() => {}); // The first call reports it.
    const { userId, calls = {} } = this.o;
    this.warming = new VoiceSession({
      line: { send: () => {}, clear: async () => 0, hangUp: () => {} },
      stt,
      tts,
      think: async function* () {},
      settings: () => mind.settings(),
      agentId: userId,
      name: this.name,
      group: false,
      history: [],
      filler: calls.filler,
      sounds: this.sounds,
      onError: () => {},
    });
    void this.warming.warm().catch(() => {});
  }

  private stopped() {
    return new AgentError("invalid_config", "This agent was stopped. Create a new one");
  }

  private disconnect(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.transport?.stop();
    this.transport = null;
  }

  private async ensureUser(): Promise<void> {
    const { server, userId, name, imageUrl } = this.o;
    let user: { name: string | null } | null = null;
    try {
      user = await server.users.get(userId);
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e;
    }
    if (!user || name !== undefined || imageUrl !== undefined) {
      user = await server.users.upsert({ id: userId, ...(name !== undefined || !user ? { name: name ?? userId } : {}), ...(imageUrl !== undefined ? { imageUrl } : {}) });
    }
    this.name = name ?? user?.name ?? userId;
  }

  /** Tells the portal that the agent runs, and with what. */
  private async register(): Promise<{ env: string }> {
    const { server, userId, voices } = this.o;
    try {
      const r = await server.request<{ env: string; settings: Partial<AgentSettings> }>("POST", `/v1/ai/agents/${encodeURIComponent(userId)}/register`, {
        llm: this.llmName.slice(0, 200),
        ...(this.stt && this.tts ? { stt: this.stt.name.slice(0, 200), tts: this.tts.name.slice(0, 200) } : {}),
        chat: true,
        calls: !!this.stt,
        ...(voices?.length ? { voices: voices.slice(0, 300) } : {}),
      });
      this.mind.usePortal(r.settings);
      this.registeredAt = Date.now();
      return r;
    } catch (e) {
      if ((e as { status?: number }).status === 404) throw new AgentError("unsupported_server", "This ByoTalk server does not support AI agents yet. Update the server", { cause: e });
      throw e;
    }
  }

  private async catchUp(): Promise<void> {
    try {
      await Promise.all([
        this.chat.catchUp(),
        this.liveCalls(),
      ]);
    } catch (e) {
      this.report(new AgentError("internal", "Missed messages and calls could not be loaded", { cause: e }));
    }
  }

  private onFrame(f: { t: string; e?: string; cid?: string; d?: Record<string, unknown> }): void {
    const d = f.d ?? {};
    if (f.t === "event" && f.e === "message.new" && f.cid) this.chat.onMessage(f.cid, d["message"] as ServerMessage);
    else if (f.t === "typing") this.chat.onTyping(String(d["cid"]), String(d["userId"]), d["state"] === "start");
    else if (f.t === "call" && d["call"]) this.onCall(d["call"] as CallInfo);
  }

  // ---------------------------------------------------------------- calls

  private onCall(call: CallInfo): void {
    const rings = call.status !== "ended" && call.participants.find((p) => p.userId === this.o.userId)?.state === "ringing";
    // Over, or answered by another process.
    if (!rings) this.ringing.get(call.id)?.abort();
    if (call.status === "ended") {
      this.considered.delete(call.id);
      this.links.get(call.id)?.end();
      return;
    }
    if (!rings || this.stopping || this.considered.has(call.id)) return;
    this.considered.add(call.id);
    const ringing = new AbortController();
    this.ringing.set(call.id, ringing);
    const answer = this.answer(call, ringing.signal)
      .catch((e: unknown) => {
        this.report(e instanceof AgentError ? e : new AgentError("call_failed", "A call could not be answered", { cause: e }));
      })
      .finally(() => {
        this.ringing.delete(call.id);
        this.answering.delete(answer);
      });
    this.answering.add(answer);
  }

  private async answer(call: CallInfo, signal: AbortSignal): Promise<void> {
    let link: CallLink | null = null;
    try {
      link = await this.prepare(call, signal);
    } catch (e) {
      if (signal.aborted) return; // nothing left to answer
      if (transient(e)) this.considered.delete(call.id); // the next look at the live calls tries again
      throw e;
    } finally {
      if (!link) {
        this.release(call.id);
        this.free(call.id);
      }
    }
    if (!link) return;
    try {
      await link.start();
    } finally {
      // Joined: every process sees that the call does not ring any more. The claim runs out by itself.
      this.stopRenewing(call.id);
    }
  }

  /** Decides whether this process answers the call. Null: it does not. */
  private async prepare(call: CallInfo, signal: AbortSignal): Promise<CallLink | null> {
    const { userId, calls = {} } = this.o;
    const { stt, tts, mind } = this;
    const rest = this.rest!;
    const callPath = (action: string) => path`/v1/calls/${call.id}/` + action;
    // Fresh, because some settings count for the whole call: the earlier messages and its longest time.
    const [settings, conversation, fromAgent] = await retry(
      () => Promise.all([mind.settings(true), this.chat.conversation(call.conversationId), this.chat.isAgent(call.createdBy)]),
      RETRY_MS,
      signal,
    );
    const group = conversation.type === "livestream" || isGroup(conversation, userId);
    // Handed over to a person, who may be signed in as this user: let it ring.
    if (signal.aborted || conversation.metadata?.[PAUSED] === true) return null;
    if (!stt || !tts || !settings.callsEnabled || fromAgent || (group && !calls.groups)) {
      await rest.request("POST", callPath("decline"), { idempotent: true });
      return null;
    }
    if (this.slots.size >= (calls.maxConcurrent ?? 20)) {
      this.considered.delete(call.id);
      this.full = true;
      return null;
    }
    this.slots.add(call.id);
    if (!(await this.claim(call.id, signal))) return null;

    const known = Math.min(100, Math.max(0, Math.floor(settings.callHistory ?? CALL_HISTORY)));
    const [caller, history] = await Promise.all([
      mind.user(call.createdBy),
      known ? this.chat.history(call.conversationId, group, known).catch(() => []) : [],
    ]);
    if (signal.aborted) return null;
    const link: CallLink = new CallLink({
      call,
      WS: this.WS!,
      agentId: userId,
      name: cleanName(this.name, userId),
      group,
      caller,
      history,
      stt,
      tts,
      detector: calls.detector,
      strict: calls.noise === "strict",
      filler: calls.filler,
      silence: calls.silence,
      ...(settings.maxCallMinutes! > 0 ? { maxMs: Math.min(settings.maxCallMinutes! * 60_000, DAY_MS) } : {}),
      sounds: this.sounds,
      onTurn: (timing, user) => this.tell("call_turn", { ...timing, callId: call.id, conversationId: call.conversationId, user }),
      settings: () => mind.settings(),
      think: (r) =>
        mind.reply({
          info: { channel: "voice", agentId: userId, conversationId: call.conversationId, callId: call.id, user: r.user },
          group,
          asker: r.asker,
          messages: r.messages,
          signal: r.signal,
          pause: () => this.pause(call.conversationId),
          endCall: r.endCall,
          ...(r.onTool ? { onTool: r.onTool } : {}),
        }),
      user: (id) => mind.user(id),
      isAgent: (id) => this.chat.isAgent(id),
      join: async () => (await rest.request<{ media: MediaGrant }>("POST", callPath("join"), { idempotent: true })).media,
      leave: () => rest.request("POST", callPath("leave"), { idempotent: true }),
      onError: (e) => this.report(e),
    });
    this.links.set(call.id, link);
    const about = { callId: call.id, conversationId: call.conversationId, user: caller };
    void link.done.then((transcript) => {
      this.links.delete(call.id);
      this.free(call.id);
      mind.forget(call.id);
      const work = this.close(call, transcript).finally(() => this.closing.delete(work));
      this.closing.add(work);
      this.tell("call_ended", { ...about, transcript });
    });
    this.tell("call_started", about);
    return link;
  }

  /** After a call. Never rejects. */
  private async close(call: CallInfo, transcript: TranscriptEntry[]): Promise<void> {
    const { server, userId: agentId, calls = {} } = this.o;
    const { id: callId, conversationId } = call;
    const failed = (message: string) => (cause: unknown) => this.report(new AgentError("call_failed", message, { cause }));
    const save = async () => {
      if (!(await this.mind.settings(true)).callTranscript) return;
      const edit = typeof calls.transcript === "function" ? { edit: calls.transcript } : {};
      await saveCall({ server, agentId, callId, conversationId, transcript, ...edit });
    };
    await Promise.all([
      calls.endForAll ? retry(() => server.calls.end(callId), RETRY_MS).catch(failed("The call could not be ended for everybody")) : null,
      save().catch(failed("The transcript of a call could not be written into its chat")),
    ]);
  }

  /**
   * Only one process answers a call. The claim is short and renewed until the agent is in the call: when a process
   * dies or stops before that, another one that waits here takes over while the phone still rings.
   */
  private async claim(callId: string, signal: AbortSignal): Promise<boolean> {
    const until = performance.now() + CLAIM_WAIT_MS;
    for (let waited = false; ; waited = true) {
      const { claimed } = await retry(() => this.claimRequest(callId), RETRY_MS, signal);
      if (claimed) {
        this.claims.set(callId, setInterval(() => void this.claimRequest(callId).catch(() => {}), (CALL_CLAIM_SECONDS * 1000) / 3));
        if (signal.aborted) return false;
        if (!waited) return true;
        // The news that somebody else answered may not have arrived yet.
        const now = await retry(() => this.rest!.request<CallInfo>("GET", path`/v1/calls/${callId}`), RETRY_MS, signal);
        return now.status !== "ended" && now.participants.some((p) => p.userId === this.o.userId && p.state === "ringing");
      }
      if (performance.now() > until) return false;
      await wait(CLAIM_POLL_MS, signal);
    }
  }

  private claimRequest(callId: string): Promise<{ claimed: boolean }> {
    return this.o.server.request("POST", `/v1/ai/agents/${encodeURIComponent(this.o.userId)}/claim`, { key: `call:${callId}`, owner: this.owner, ttlSeconds: CALL_CLAIM_SECONDS });
  }

  private stopRenewing(callId: string): boolean {
    clearInterval(this.claims.get(callId));
    return this.claims.delete(callId);
  }

  /** Gives an unanswered call to the other processes. */
  private release(callId: string): void {
    if (!this.stopRenewing(callId)) return;
    const { server, userId } = this.o;
    void server.request("POST", `/v1/ai/agents/${encodeURIComponent(userId)}/release`, { key: `call:${callId}`, owner: this.owner }).catch(() => {});
  }

  /** Room for one more call: one that was left ringing because of `maxConcurrent` may still ring. */
  private free(callId: string): void {
    if (!this.slots.delete(callId) || !this.full || this.stopping) return;
    this.full = false;
    void this.liveCalls().catch((e: unknown) => this.report(new AgentError("internal", "Waiting calls could not be loaded", { cause: e })));
  }

  private async liveCalls(): Promise<void> {
    const { data } = await this.rest!.request<{ data: CallInfo[] }>("GET", "/v1/calls", { query: { live: "true", limit: 100 } });
    for (const c of data) this.onCall(c);
  }

  // ---------------------------------------------------------------- events

  private tell<E extends keyof AgentEvents>(event: E, data: Parameters<AgentEvents[E]>[0]): void {
    this.emitter.emit(event, data);
  }

  private report(e: AgentError): void {
    if (this.emitter.listenerCount("error")) this.tell("error", e);
    // Causes can quote what people wrote, so only the message is logged.
    else console.error(`[byotalk/ai] ${e.code}: ${e.message}`);
  }
}

/** An AI user for chat and calls. Your API keys and data stay in your backend; rules, voice and language come from the portal. */
export const createByotalkAgent = (options: AgentOptions): ByotalkAgent => new ByotalkAgent(options);
