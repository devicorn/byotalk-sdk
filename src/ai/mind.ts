// What the agent knows and how it answers: settings, context and the model, for chat and calls alike.
import type { ChatServer } from "../server/index.js";
import { alternate } from "./brain.js";
import { guard, within } from "./flow.js";
import { buildSystem } from "./prompt.js";
import { withoutThinking } from "./text.js";
import { AgentError, type AgentMessage, type AgentSettings, type AgentTool, type AgentUser, type Brain, type MaybePromise, type ToolContext, type TurnInfo } from "./types.js";

/** Per person or per conversation, computed for every answer. */
export type ContextSource = string | ((info: TurnInfo) => MaybePromise<string | null | undefined>);

const SETTINGS_TTL_MS = 5_000;
const CONTEXT_TTL_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 10_000;
const USER_TTL_MS = 5 * 60_000;
const MAX_USERS = 1_000;
/** Longest wait for the next text. A caller hears silence, so calls allow less thinking than chats. */
const TEXT_TIMEOUT_MS = { chat: 180_000, voice: 15_000 } as const;
/** Longest wait for any sign of life from the model: text, thinking or a tool step. */
const IDLE_TIMEOUT_MS = 45_000;

const DEFAULTS: AgentSettings = {
  chatEnabled: true,
  callsEnabled: true,
  rules: null,
  greeting: null,
  fallback: null,
  language: null,
  voice: null,
  speed: null,
  replyLength: null,
  interruptions: null,
  pauseMs: null,
};

/** The portal decides; the code fills in what the portal leaves empty. */
export function mergeSettings(code: Partial<AgentSettings>, portal: Partial<AgentSettings>): AgentSettings {
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const source of [code, portal] as Record<string, unknown>[]) {
    for (const key of Object.keys(DEFAULTS)) if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
  }
  // Two switches in a row: either side can turn a channel off.
  out["chatEnabled"] = (code.chatEnabled ?? true) && (portal.chatEnabled ?? true);
  out["callsEnabled"] = (code.callsEnabled ?? true) && (portal.callsEnabled ?? true);
  return out as unknown as AgentSettings;
}

/** One line without characters that could pass for structure: users choose their own names. */
export function cleanName(name: string | null | undefined, fallback: string): string {
  const s = (name ?? "")
    .replace(/[\p{C}\p{Z}]+/gu, " ")
    .replace(/[:[\]{}<>#`*]/g, "")
    .trim()
    .slice(0, 60);
  return s || fallback;
}

export interface ReplyRequest {
  info: TurnInfo;
  group: boolean;
  messages: AgentMessage[];
  signal: AbortSignal;
  pause: () => Promise<void>;
  endCall?: () => void;
  /** A tool was started, so the answer must not be computed again. */
  onTool?: () => void;
}

export interface MindOptions {
  server: ChatServer;
  agentId: string;
  name: () => string;
  brain: Brain;
  tools: AgentTool[];
  instructions: string;
  context: ContextSource | undefined;
  settings: Partial<AgentSettings>;
  /** Voices the TTS provider knows. Empty: not told. */
  voices: ReadonlySet<string>;
  onError: (e: AgentError) => void;
}

export class Mind {
  private portal: Partial<AgentSettings> | null = null;
  private portalAt = -Infinity;
  private loading: Promise<Partial<AgentSettings>> | null = null;
  private readonly contexts = new Map<string, { value: string; at: number; refreshing: boolean }>();
  private readonly users = new Map<string, { user: Promise<AgentUser>; at: number }>();
  private wrongVoice: string | null = null;

  constructor(private readonly o: MindOptions) {}

  /** False when the framework runs its own tools, whose effects are not visible here. */
  get ownTools(): boolean {
    return !this.o.brain.tools;
  }

  async settings(): Promise<AgentSettings> {
    if (!this.portal || performance.now() - this.portalAt > SETTINGS_TTL_MS) {
      this.loading ??= this.o.server
        .request<{ settings: Partial<AgentSettings> }>("GET", `/v1/ai/agents/${encodeURIComponent(this.o.agentId)}`)
        .then((r) => {
          this.usePortal(r.settings);
          return r.settings;
        })
        .finally(() => (this.loading = null));
      // With older settings at hand, a slow or failing API must not stop the conversation.
      if (this.portal) await within(this.loading, { ms: 1_000 }).catch(() => {});
      else await this.loading;
    }
    const s = mergeSettings(this.o.settings, this.portal ?? {});
    if (s.voice && this.o.voices.size && !this.o.voices.has(s.voice)) {
      if (this.wrongVoice !== s.voice) {
        this.wrongVoice = s.voice;
        this.o.onError(new AgentError("invalid_config", `The voice "${s.voice}" from the settings is not in \`voices\`. Using the default voice; choose another one in the portal`));
      }
      s.voice = this.o.settings.voice ?? null;
    }
    return s;
  }

  usePortal(settings: Partial<AgentSettings>): void {
    this.portal = settings;
    this.portalAt = performance.now();
  }

  user(id: string): Promise<AgentUser> {
    const known = this.users.get(id);
    if (known && performance.now() - known.at < USER_TTL_MS) return known.user;
    const user = this.o.server.request<{ id: string; name: string | null; metadata?: Record<string, unknown> }>("GET", `/v1/users/${encodeURIComponent(id)}`).then(
      (u) => ({ id, name: u.name ?? null, metadata: u.metadata ?? {} }),
      () => {
        this.users.delete(id);
        return { id, name: null, metadata: {} };
      },
    );
    this.users.delete(id);
    this.users.set(id, { user, at: performance.now() });
    if (this.users.size > MAX_USERS) this.users.delete(this.users.keys().next().value!);
    return user;
  }

  /** Forgets the context of a finished call. */
  forget(callId: string): void {
    for (const k of this.contexts.keys()) if (k.startsWith(`${callId} `)) this.contexts.delete(k);
  }

  async *reply(r: ReplyRequest): AsyncGenerator<string> {
    const { info, signal } = r;
    const [settings, userContext] = await within(Promise.all([this.settings(), this.context(info)]), { signal, ms: CONTEXT_TIMEOUT_MS * 2 });
    const system = buildSystem({ channel: info.channel, name: this.o.name(), group: r.group, settings, context: this.o.instructions, userContext });
    const messages = alternate(r.messages);
    let running = 0;
    let usedTool = false;
    let silent = false;
    const toolContext = (s: AbortSignal): ToolContext => ({
      ...info,
      signal: s,
      pause: async () => {
        silent = true;
        await r.pause();
      },
      ...(r.endCall
        ? {
            endCall: () => {
              silent = true;
              r.endCall!();
            },
          }
        : {}),
    });
    const tools = this.o.tools.map((t): AgentTool => ({
      ...t,
      execute: async (args, ctx) => {
        running++;
        usedTool = true;
        r.onTool?.();
        try {
          return await t.execute(args, ctx);
        } catch (e) {
          this.o.onError(new AgentError("internal", `The tool "${t.name}" failed`, { cause: e }));
          return { error: "The tool failed." };
        } finally {
          running--;
        }
      },
    }));

    for (let attempt = 0; ; attempt++) {
      let any = false;
      try {
        const busy = () => running > 0;
        const model = (s: AbortSignal) => this.o.brain.stream({ ...info, system, messages, tools, toolContext: toolContext(s), signal: s });
        const source = (s: AbortSignal) => withoutThinking(guard(model, { signal: s, ms: IDLE_TIMEOUT_MS, busy }));
        for await (const text of guard(source, { signal, ms: TEXT_TIMEOUT_MS[info.channel], busy })) {
          any ||= text.trim() !== "";
          yield text;
        }
        // A tool that hands over or hangs up may be all the model wanted to do.
        if (any || silent) return;
        throw new AgentError("llm_failed", "The model returned no text");
      } catch (e) {
        if (signal.aborted) throw e;
        const err = e instanceof AgentError ? e : new AgentError("llm_failed", "The model failed", { cause: e });
        // Tools act on the world: never run them twice for one message.
        if (any || usedTool || this.ownTools || attempt > 0 || err.code !== "llm_failed") throw err;
      }
    }
  }

  private async context(info: TurnInfo): Promise<string> {
    const { context } = this.o;
    if (typeof context !== "function") return context ?? "";
    const load = async () => (await within(Promise.resolve().then(() => context(info)), { ms: CONTEXT_TIMEOUT_MS })) ?? "";
    if (!info.callId) return load().catch((e: unknown) => this.noContext(e));
    // In a call every moment of silence counts: the last value is used while a new one loads.
    const key = `${info.callId} ${info.user.id}`;
    const known = this.contexts.get(key);
    if (known) {
      if (!known.refreshing && performance.now() - known.at > CONTEXT_TTL_MS) {
        known.refreshing = true;
        void load()
          .then((v) => (known.value = v))
          .catch((e: unknown) => void this.noContext(e))
          .finally(() => {
            known.refreshing = false;
            known.at = performance.now();
          });
      }
      return known.value;
    }
    try {
      const value = await load();
      this.contexts.set(key, { value, at: performance.now(), refreshing: false });
      return value;
    } catch (e) {
      return this.noContext(e);
    }
  }

  private noContext(e: unknown): string {
    this.o.onError(new AgentError("internal", "`context` failed", { cause: e }));
    return "Information about this person could not be loaded. If you need it, say that you cannot look it up right now.";
  }
}
