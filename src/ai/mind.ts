// What the agent knows and how it answers: settings, context and the model, for chat and calls alike.
import type { ChatServer } from "../server/index.js";
import { alternate } from "./brain.js";
import { guard, IDLE_TIMEOUT_MS, TEXT_TIMEOUT_MS, TimeoutError, within } from "./flow.js";
import { buildSystem } from "./prompt.js";
import { withoutLeadIn, withoutThinking } from "./text.js";
import { AgentError, type AgentMessage, type AgentSettings, type AgentTool, type AgentUser, type Brain, type MaybePromise, type ToolContext, type TurnInfo } from "./types.js";

/** Per person or per conversation, computed for every answer. */
export type ContextSource = string | ((info: TurnInfo) => MaybePromise<string | null | undefined>);

const SETTINGS_TTL_MS = 5_000;
const CONTEXT_TTL_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 10_000;
const USER_TTL_MS = 5 * 60_000;
const MAX_USERS = 1_000;
const TOOL_TIMEOUT_MS = { chat: 120_000, voice: 30_000 } as const;
/** What a person's tools returned is kept for the next answers: the text of an answer leaves most of it out. */
const MAX_RESULTS = 8;
/** A call forgets them when it ends. A chat has no end. */
const CHAT_RESULTS_TTL_MS = 24 * 3_600_000;
const MAX_RESULT_CHARS = 2_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const INTERRUPTED =
  "An earlier attempt to answer this message was interrupted after it had started tools. They may or may not have taken effect. " +
  "Nothing was run now. Tell the user that you could not confirm whether their request went through.";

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
  callHistory: null,
  callTranscript: null,
  maxCallMinutes: null,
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

interface ToolResult {
  text: string;
  at: number;
}

function resultsKey(info: TurnInfo): string {
  return `${info.callId ?? info.conversationId} ${info.user.id}`;
}

function expired(r: ToolResult): boolean {
  return Date.now() - r.at >= CHAT_RESULTS_TTL_MS;
}

function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
}

function brief(value: unknown): string {
  let s: string | undefined;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    // Not every value can be written as text.
  }
  s ??= String(value);
  return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}… (shortened)` : s;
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

/**
 * How the model tells the people of a group apart. A second person with the same name gets their id behind it, and
 * further lines of a message are indented: otherwise one person could write lines that look like another person's.
 */
export class Speakers {
  private readonly labels = new Map<string, string>();

  label(user: Pick<AgentUser, "id" | "name">): string {
    let label = this.labels.get(user.id);
    if (label === undefined) {
      const name = cleanName(user.name, user.id).replace(/[:：]/g, " ");
      const taken = new Set([...this.labels.values()].map((l) => l.toLowerCase()));
      label = [name, `${name} (${user.id})`].find((l) => !taken.has(l.toLowerCase())) ?? user.id;
      this.labels.set(user.id, label);
    }
    return label;
  }

  line(user: Pick<AgentUser, "id" | "name">, text: string): string {
    return `${this.label(user)}: ${text.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, "\n  ")}`;
  }
}

export interface ReplyRequest {
  info: TurnInfo;
  group: boolean;
  /** In a group: the name in front of the messages of `info.user`, whose request this is. */
  asker?: string;
  messages: AgentMessage[];
  signal: AbortSignal;
  pause: () => Promise<void>;
  endCall?: () => void;
  setMetadata?: (data: Record<string, unknown>) => void;
  /** Called before every tool. False: an earlier attempt at this answer already ran tools, so none may run now. */
  onTool?: () => Promise<boolean>;
}

export interface MindOptions {
  server: ChatServer;
  agentId: string;
  name: () => string;
  brain: Brain;
  /** The model for calls. */
  callBrain?: Brain;
  tools: AgentTool[];
  instructions: string;
  context: ContextSource | undefined;
  settings: Partial<AgentSettings>;
  /** Calls say a filler when a tool starts. */
  toolFiller?: boolean;
  /** Voices the TTS provider knows. Empty: not told. */
  voices: ReadonlySet<string>;
  onError: (e: AgentError) => void;
}

export class Mind {
  private portal: Partial<AgentSettings> | null = null;
  private portalAt = -Infinity;
  private loading: Promise<Partial<AgentSettings>> | null = null;
  private readonly contexts = new Map<string, { value: string; at: number; refreshing: boolean }>();
  /** Per call or conversation, and person: in a group, nobody gets to hear what a tool returned for somebody else. Last used last. */
  private readonly results = { chat: new Map<string, ToolResult[]>(), voice: new Map<string, ToolResult[]>() };
  private readonly users = new Map<string, { user: Promise<AgentUser>; at: number }>();
  private wrongVoice: string | null = null;

  constructor(private readonly o: MindOptions) {}

  /** False when the framework runs its own tools, whose effects are not visible here. */
  get ownTools(): boolean {
    return !this.o.brain.tools;
  }

  /** `fresh`: do not rely on settings that were loaded a moment ago. */
  async settings(fresh = false): Promise<AgentSettings> {
    if (fresh || !this.portal || performance.now() - this.portalAt > SETTINGS_TTL_MS) {
      this.loading ??= this.o.server
        .request<{ settings: Partial<AgentSettings> }>("GET", `/v1/ai/agents/${encodeURIComponent(this.o.agentId)}`)
        .then((r) => {
          this.usePortal(r.settings);
          return r.settings;
        })
        .finally(() => (this.loading = null));
      // With older settings at hand, a slow or failing API must not stop the conversation.
      // A caller does not wait for them at all: the next answer uses the new ones.
      if (!this.portal) await this.loading;
      else if (fresh) await within(this.loading, { ms: 5_000 }).catch(() => {});
      else this.loading.catch(() => {});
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
    for (const kept of [this.contexts, this.results.voice]) for (const k of kept.keys()) if (k.startsWith(`${callId} `)) kept.delete(k);
  }

  private remember(info: TurnInfo, tool: string, args: unknown, result: unknown): void {
    const results = this.results[info.channel];
    const key = resultsKey(info);
    const kept = this.remembered(info);
    kept.push({ text: `${tool}(${brief(args)}): ${brief(result)}`, at: Date.now() });
    if (kept.length > MAX_RESULTS) kept.shift();
    results.delete(key);
    results.set(key, kept);
    for (const [k, old] of results) {
      if (results.size <= MAX_USERS && !(info.channel === "chat" && expired(old.at(-1)!))) break;
      results.delete(k);
    }
  }

  private remembered(info: TurnInfo): ToolResult[] {
    const kept = this.results[info.channel].get(resultsKey(info)) ?? [];
    return info.channel === "chat" ? kept.filter((r) => !expired(r)) : kept;
  }

  async *reply(r: ReplyRequest): AsyncGenerator<string> {
    const { info, signal } = r;
    const [settings, userContext] = await within(Promise.all([this.settings(), this.context(info)]), { signal, ms: CONTEXT_TIMEOUT_MS * 2 });
    const brain = info.channel === "voice" ? (this.o.callBrain ?? this.o.brain) : this.o.brain;
    const messages = alternate(r.messages);
    const now = Date.now();
    const system = buildSystem({
      channel: info.channel,
      name: this.o.name(),
      group: r.group,
      asker: r.asker,
      settings,
      context: this.o.instructions,
      userContext,
      toolFiller: this.o.toolFiller,
      toolResults: this.remembered(info).map((t) => (info.channel === "chat" ? `${ago(now - t.at)}: ${t.text}` : t.text)),
      mayHaveActed: (this.o.tools.length > 0 || !brain.tools) && messages.some((m) => m.role === "assistant"),
    });
    let running = 0;
    let usedTool = false;
    let toolsRun = 0;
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
      ...(r.setMetadata ? { setMetadata: r.setMetadata } : {}),
    });
    const tools = this.o.tools.map((t): AgentTool => ({
      ...t,
      execute: async (args, ctx) => {
        let started = false;
        running++;
        toolsRun++;
        usedTool = true;
        try {
          if (r.onTool && !(await r.onTool())) {
            this.o.onError(new AgentError("internal", `An answer was interrupted after it had started tools, so "${t.name}" was not run again`));
            return { error: INTERRUPTED };
          }
          ctx.signal.throwIfAborted();
          started = true;
          const result = await this.runTool(t, args, ctx);
          this.remember(info, t.name, args, result);
          return result;
        } catch (e) {
          if (ctx.signal.aborted) {
            if (started) this.remember(info, t.name, args, "Interrupted before it returned. It may still have taken effect.");
            throw e;
          }
          this.o.onError(new AgentError("internal", `The tool "${t.name}" failed`, { cause: e }));
          const problem = { error: e instanceof TimeoutError ? "The tool did not answer in time. It may still take effect, so do not say that it failed or succeeded." : "The tool failed." };
          this.remember(info, t.name, args, problem);
          return problem;
        } finally {
          running--;
        }
      },
    }));

    for (let attempt = 0; ; attempt++) {
      let any = false;
      try {
        const busy = () => running > 0;
        const model = (s: AbortSignal) => brain.stream({ ...info, system, messages, tools, toolContext: toolContext(s), signal: s });
        const source = (s: AbortSignal) => withoutThinking(guard(model, { signal: s, ms: IDLE_TIMEOUT_MS, busy }));
        const spoken = guard(source, { signal, ms: TEXT_TIMEOUT_MS[info.channel], busy });
        const quiet = info.channel === "voice" && this.o.toolFiller;
        for await (const text of quiet ? withoutLeadIn(spoken, { tools: () => toolsRun, keep: () => silent }) : spoken) {
          any ||= text.trim() !== "";
          yield text;
        }
        // A tool that hands over or hangs up may be all the model wanted to do.
        if (any || silent) return;
        throw new AgentError("llm_failed", "The model returned no text");
      } catch (e) {
        if (signal.aborted) throw e;
        const err = e instanceof AgentError ? e : new AgentError("llm_failed", "The model failed", { cause: e });
        // A caller already waited the whole time limit: the spoken fallback now is better than as much silence again.
        if (info.channel === "voice" && e instanceof TimeoutError) throw err;
        // Tools act on the world: never run them twice for one message.
        if (any || usedTool || !brain.tools || attempt > 0 || err.code !== "llm_failed") throw err;
      }
    }
  }

  private async runTool(t: AgentTool, args: unknown, ctx: ToolContext): Promise<unknown> {
    const cut = new AbortController();
    const signal = AbortSignal.any([ctx.signal, cut.signal]);
    try {
      return await within(Promise.resolve().then(() => t.execute(args, { ...ctx, signal })), {
        signal: ctx.signal,
        ms: Math.min(t.timeoutMs ?? TOOL_TIMEOUT_MS[ctx.channel], MAX_TIMER_MS),
      });
    } catch (e) {
      if (e instanceof TimeoutError) cut.abort(e);
      throw e;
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
