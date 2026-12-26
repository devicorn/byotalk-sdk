// Answers chat messages (docs/20-AI.md §4.3): collects what is written in a row, answers it once, and never
// answers itself, another agent, or a conversation a person took over.
import { createHash, randomUUID } from "node:crypto";
import type { ServerConversation, ServerMessage } from "../core/conversation.js";
import { path, sleep } from "../core/util.js";
import type { ChatServer } from "../server/index.js";
import { within } from "./flow.js";
import { cleanName, type Mind, Speakers } from "./mind.js";
import { splitText } from "./text.js";
import { AgentError, type AgentMessage, type AgentSettings, type AgentUser, type MaybePromise, type TurnInfo } from "./types.js";

/** An answer that is about to be sent. */
export interface ChatAnswer extends TurnInfo {
  text: string;
  /** The model failed: `text` is the message for that case. */
  fallback: boolean;
}

export interface ChatOptions {
  /** In group conversations, answer `"mention"` (messages with the agent's name, or replies to it), `"all"` or `"never"`. Default `"mention"`. */
  groups?: "mention" | "all" | "never";
  /** Messages sent within this time are answered together. Default 1000. */
  collectMs?: number;
  /** How many earlier messages the model sees, at most 100. Default 30. */
  historyLimit?: number;
  /** After a restart, messages up to this age are still answered. Default 5. */
  catchUpMinutes?: number;
  /**
   * Your own data in the `metadata` of every answer, or a function that returns it for one answer. It may run more than once
   * for a request, and gets 10 seconds. What a tool passed to `ctx.setMetadata()` is added and wins.
   *
   * `ai` and `aiAnswered` belong to the agent and cannot be set. All together may be 4,096 bytes of JSON, 5 levels deep.
   * With data that is larger or not JSON, the answer is sent without it and `error` says so.
   */
  metadata?: Record<string, unknown> | ((answer: ChatAnswer) => MaybePromise<Record<string, unknown> | null | undefined>);
}

/** In the metadata of a conversation: a person took over. */
export const PAUSED = "aiPaused";
/** Kept by the server: the newest message when the agent was brought back. */
const RESUMED = "aiResumedSeq";
/** Enough to find the last answer of the agent, however little history the model gets. */
const MIN_LISTED = 30;
const MAX_COLLECT_MS = 8_000;
const MAX_RESTARTS = 3;
/** One process at a time answers a conversation. A process that dies holds the others up for this long at most. */
const LEASE_SECONDS = 30;
const LEASE_RENEW_MS = 10_000;
const LEASE_WAIT_MS = 10 * 60_000;
/** For how long an interrupted answer is remembered to have started tools. */
const TOOLS_SECONDS = 3_600;
const CLAIM_RETRY_MS = [300, 1_000, 2_000];
const SEND_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const MAX_REMEMBERED = 10_000;
const MAX_CATCH_UP_PAGES = 20;
/** Keeps a catch-up of many conversations below the rate limit of the API. */
const CATCH_UP_GAP_MS = 50;
const AGENT_TTL_MS = 5 * 60_000;
const MAX_KNOWN_USERS = 1_000;
const METADATA_TIMEOUT_MS = 10_000;
/** The limits of the API for `metadata`. */
const METADATA_BYTES = 4_096;
const METADATA_DEPTH = 5;
const PART_CHARS = 4_500;
const MAX_PARTS = 4;
const TYPING_MS = 3_500;
export const FALLBACK_TEXT = "Sorry, I can't answer right now. Please try again in a moment.";

interface Room {
  timer: ReturnType<typeof setTimeout> | null;
  collectingSince: number;
  typingUntil: number;
  /** Set while an answer is computed. Aborting it starts over with the newer messages. */
  controller: AbortController | null;
  /** The answer can no longer be started over. */
  locked: boolean;
  /** Who is being answered in a group. */
  asker: string | null;
  /** The newest message the answer in progress takes into account. 0: the messages were not read yet. */
  listed: number;
  /** Older messages (in ms since 1970) are context, not requests. */
  since: number;
  running: boolean;
  again: boolean;
  restarts: number;
  failures: number;
}

/** A conversation the agent may answer in, as it is now. */
interface State {
  settings: AgentSettings;
  group: boolean;
  /** Oldest first, with deleted ones. */
  all: ServerMessage[];
  /** Messages up to this one need no answer. */
  answered: number;
}

interface Job {
  room: Room | null;
  signal: AbortSignal;
  since: number;
  /** How often the answer was started over. */
  tries: { restarts: number };
  upTo?: number;
  env?: string;
}

interface Lease {
  owner: string;
  /** Aborted when the job is, or when another process took over. */
  signal: AbortSignal;
  /** False: another process answers this conversation now. */
  hold: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** An answer in parts, sent from part `from` on. */
interface Answer {
  parts: string[];
  from: number;
  last: ServerMessage;
  metadata: Record<string, unknown>;
}

export interface ChatEngineOptions extends Required<Omit<ChatOptions, "metadata">>, Pick<ChatOptions, "metadata"> {
  server: ChatServer;
  agentId: string;
  name: () => string;
  mind: Mind;
  typing: (conversationId: string, state: boolean) => void;
  markRead: (conversationId: string, seq: number, env?: string) => Promise<void>;
  onError: (e: AgentError) => void;
}

/** What a model sees of a message. */
function contentOf(m: ServerMessage): string {
  const files = (m.attachments ?? []).map((a) => `[attachment: ${cleanName((a as { name?: string }).name, "file")}]`);
  return [m.text ?? "", ...files].filter(Boolean).join("\n");
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Whether the agent treats a conversation as a group. A group whose only other member is one person is a one-to-one
 * talk (apps often make one such group per topic): the agent answers every message there and greets on calls.
 */
export const isGroup = (c: Pick<ServerConversation, "type" | "members">, agentId: string) =>
  c.type === "group" && (!c.members || c.members.filter((m) => m.userId !== agentId).length !== 1);

export const mentions = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(name)}(?![\\p{L}\\p{N}_])`, "iu").test(text);

function depth(v: unknown): number {
  return v !== null && typeof v === "object" ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0;
}

/** A copy of `data` that the API takes. Throws when there is none. */
function checkedMetadata(data: Record<string, unknown>): Record<string, unknown> {
  // The database takes neither zero bytes nor halves of a surrogate pair, which cutting a text leaves behind.
  const clean = (text: string) => text.replace(/\0/g, "").replace(/\p{Surrogate}/gu, "\ufffd");
  const json = JSON.stringify(data, (_, v: unknown) => {
    if (typeof v === "string") return clean(v);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).map(([key, value]) => [clean(key), value]));
  });
  const { ai: _ai, aiAnswered: _aiAnswered, ...own } = JSON.parse(json) as Record<string, unknown>;
  const bytes = Buffer.byteLength(JSON.stringify({ ...own, ai: true, aiAnswered: Number.MAX_SAFE_INTEGER }));
  if (bytes > METADATA_BYTES) throw new Error(`It is ${bytes} bytes of JSON; the limit is ${METADATA_BYTES}`);
  if (depth(own) > METADATA_DEPTH) throw new Error(`It is nested more than ${METADATA_DEPTH} levels deep`);
  return own;
}

/** The same id for the same answer: a retry or a second process cannot send it twice. */
export function messageId(...parts: (string | number)[]): `${string}-${string}-${string}-${string}-${string}` {
  const h = createHash("sha256").update(parts.join("\n")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Worth another try: no answer from the API, or one that says "later". */
export function transient(e: unknown): boolean {
  const status = (e as { status?: number } | null)?.status;
  return status === undefined || status >= 500 || status === 429 || status === 408;
}

export async function retry<T>(run: () => Promise<T>, delays: number[], signal?: AbortSignal): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= delays.length || signal?.aborted || !transient(e)) throw e;
      await wait(delays[i]!, signal);
    }
  }
}

/** Like `sleep`, but rejects as soon as `signal` aborts. */
export const wait = (ms: number, signal?: AbortSignal) => within(sleep(ms), { signal, ms: ms + 60_000 });

function remember(map: Map<string, number>, cid: string, seq: number): void {
  map.delete(cid);
  map.set(cid, seq);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
}

export class ChatEngine {
  private readonly rooms = new Map<string, Room>();
  private readonly webhooks = new Set<AbortController>();
  private readonly running = new Set<Promise<void>>();
  /** Per conversation: the newest message that was looked at and left nothing to do. */
  private readonly settled = new Map<string, number>();
  /** Per conversation: messages whose answer the API refuses. */
  private readonly gaveUp = new Map<string, number>();
  /** Long answers whose first part was sent. That part marks the request as answered, so the rest is kept here. */
  private readonly unsent = new Map<string, Answer>();
  private catchingUp: Promise<void> | null = null;
  /** Whether a user is an agent. Last checked last. */
  private readonly agents = new Map<string, { agent: Promise<boolean>; at: number }>();
  private stopped = false;

  constructor(private readonly o: ChatEngineOptions) {}

  onMessage(cid: string, m: ServerMessage): void {
    if (this.stopped || !this.isCandidate(m)) return;
    const room = this.room(cid, Date.parse(m.createdAt));
    if (room.running) {
      // Until the messages are read, a new one is simply among them.
      if (!room.listed) room.again = true;
      if (m.seq <= room.listed || !room.listed) return;
      const other = room.asker !== null && room.asker !== m.senderId;
      // The request of somebody else gets its own answer, after this one.
      if (other && (this.o.groups === "all" || m.replyTo || this.named(m))) room.locked = true;
      if (!other && room.controller && !room.locked && room.restarts < MAX_RESTARTS) {
        room.restarts++;
        room.controller.abort();
      }
      room.again = true;
      return;
    }
    this.collect(cid, room);
  }

  onTyping(cid: string, userId: string, typing: boolean): void {
    const room = this.rooms.get(cid);
    if (!room?.timer || userId === this.o.agentId) return;
    room.typingUntil = typing ? performance.now() + 6_000 : 0;
    this.collect(cid, room);
  }

  /** Conversations with messages the agent has not seen: it was away, or an answer was interrupted. */
  catchUp(): Promise<void> {
    this.catchingUp ??= this.findUnread().finally(() => (this.catchingUp = null));
    return this.catchingUp;
  }

  private async findUnread(): Promise<void> {
    type Listed = ServerConversation & { unreadCount?: number; lastActivityAt: string; lastMessage?: ServerMessage | null };
    const since = Date.now() - this.o.catchUpMinutes * 60_000;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CATCH_UP_PAGES; page++) {
      const r = await this.o.server.request<{ data: Listed[]; nextCursor: string | null }>("GET", "/v1/conversations", undefined, {
        query: { userId: this.o.agentId, limit: 50, cursor },
      });
      for (const c of r.data) {
        // Newest first.
        if (this.stopped || Date.parse(c.lastActivityAt) < since) return;
        // Whoever wrote last: an open request may stand before the message of another agent.
        if (!c.unreadCount || (c.lastMessage?.seq ?? Infinity) <= (this.settled.get(c.id) ?? 0)) continue;
        const room = this.room(c.id, since);
        if (room.running) room.again = true;
        else if (!room.timer) this.collect(c.id, room);
        await sleep(CATCH_UP_GAP_MS);
      }
      if (!r.nextCursor) return;
      cursor = r.nextCursor;
    }
  }

  /** For `message.created` webhooks. Resolves when the message was answered, or needs no answer. */
  async handle(cid: string, m: ServerMessage, env: string): Promise<void> {
    if (!this.isCandidate(m)) return;
    // A rejected webhook is delivered again.
    if (this.stopped) throw new AgentError("internal", "This agent was stopped");
    const controller = new AbortController();
    const { signal } = controller;
    this.webhooks.add(controller);
    const job: Job = { room: null, signal, since: this.since(Date.parse(m.createdAt)), tries: { restarts: 0 }, upTo: m.seq, env };
    const all = async () => {
      try {
        await wait(this.o.collectMs, signal);
        while (await this.answer(cid, job));
        signal.throwIfAborted();
      } finally {
        this.webhooks.delete(controller);
      }
    };
    await this.track(all());
  }

  /** Answers in progress are finished if they take less than `graceMs`. */
  async stop(graceMs: number): Promise<void> {
    this.stopped = true;
    for (const r of this.rooms.values()) {
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
    }
    const cut = setTimeout(() => {
      const stopped = new AgentError("internal", "The agent was stopped before it could answer");
      for (const c of [...this.webhooks, ...[...this.rooms.values()].map((r) => r.controller)]) c?.abort(stopped);
    }, graceMs);
    await Promise.allSettled(this.running);
    clearTimeout(cut);
    this.rooms.clear();
  }

  async pause(cid: string, paused: boolean): Promise<void> {
    if (paused) this.rooms.get(cid)?.controller?.abort();
    await this.setPaused(cid, paused);
  }

  /** The last messages, oldest first, as a model sees them. */
  async history(cid: string, group: boolean, limit: number): Promise<AgentMessage[]> {
    const { data } = await this.o.server.messages.list(cid, { limit });
    return this.toModel((data as ServerMessage[]).reverse().filter((m) => !m.deletedAt && m.senderId), group ? new Speakers() : null);
  }

  isAgent(userId: string): Promise<boolean> {
    const known = this.agents.get(userId);
    if (known && performance.now() - known.at < AGENT_TTL_MS) return known.agent;
    const agent = this.o.server.request("GET", path`/v1/ai/agents/${userId}`).then(
      () => true,
      (e: unknown) => {
        if ((e as { status?: number }).status === 404) return false;
        this.agents.delete(userId);
        throw e;
      },
    );
    this.agents.delete(userId);
    this.agents.set(userId, { agent, at: performance.now() });
    if (this.agents.size > MAX_KNOWN_USERS) this.agents.delete(this.agents.keys().next().value!);
    return agent;
  }

  private isCandidate(m: ServerMessage): boolean {
    return !!m.senderId && m.senderId !== this.o.agentId && !m.deletedAt && m.metadata?.["ai"] !== true;
  }

  /** A message sent while the agent runs is always answered, an older one within `catchUpMinutes`. */
  private since(sentAt: number): number {
    return Math.min(sentAt, Date.now() - this.o.catchUpMinutes * 60_000);
  }

  private room(cid: string, sentAt: number): Room {
    let r = this.rooms.get(cid);
    if (!r) {
      r = {
        timer: null,
        collectingSince: 0,
        typingUntil: 0,
        controller: null,
        locked: false,
        asker: null,
        listed: 0,
        since: this.since(sentAt),
        running: false,
        again: false,
        restarts: 0,
        failures: 0,
      };
      this.rooms.set(cid, r);
    }
    r.since = Math.min(r.since, sentAt);
    return r;
  }

  /** Waits for a short silence, longer while somebody types. */
  private collect(cid: string, room: Room): void {
    const now = performance.now();
    if (room.timer) clearTimeout(room.timer);
    else room.collectingSince = now;
    const until = Math.min(Math.max(now + this.o.collectMs, room.typingUntil), room.collectingSince + Math.max(MAX_COLLECT_MS, this.o.collectMs));
    room.timer = setTimeout(() => {
      room.timer = null;
      void this.track(this.run(cid, room));
    }, Math.max(0, until - now));
  }

  private track(p: Promise<void>): Promise<void> {
    this.running.add(p);
    return p.finally(() => this.running.delete(p));
  }

  private async run(cid: string, room: Room): Promise<void> {
    const controller = new AbortController();
    Object.assign(room, { running: true, again: false, locked: false, asker: null, listed: 0, controller, typingUntil: 0 });
    try {
      if (await this.answer(cid, { room, signal: controller.signal, since: room.since, tries: room })) room.again = true;
    } catch (e) {
      if (!controller.signal.aborted) this.o.onError(e instanceof AgentError ? e : new AgentError("internal", "A chat message could not be answered", { cause: e }));
      // Usually the API was briefly unreachable. After that, the next catch-up tries again.
      if (!controller.signal.aborted && room.failures++ < 2) room.again = true;
      else this.unsent.delete(cid);
    }
    room.running = false;
    room.controller = null;
    if (room.again && !this.stopped) this.collect(cid, room);
    else this.rooms.delete(cid);
  }

  /** Answers one person. True: look again, there may be more to answer. */
  private async answer(cid: string, job: Job): Promise<boolean> {
    await this.sendRest(cid, job.signal);
    // Most messages in groups are not for the agent: find that out before taking the lease.
    if (!(await this.look(cid, job))) return false;
    const lease = await this.lease(cid, job.signal);
    try {
      const more = await this.turn(cid, job, lease);
      return more || (lease.signal.aborted && !job.signal.aborted);
    } catch (e) {
      if (lease.signal.aborted && !job.signal.aborted) return true;
      throw e;
    } finally {
      await lease.release();
    }
  }

  private async claim(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    const url = `/v1/ai/agents/${encodeURIComponent(this.o.agentId)}/claim`;
    const { claimed } = await retry(() => this.o.server.request<{ claimed: boolean }>("POST", url, { key, owner, ttlSeconds }), CLAIM_RETRY_MS);
    return claimed;
  }

  /**
   * Makes this process the only one that answers the conversation. Others wait until the answer was sent, then look
   * whether anything is left; if this process dies, they take over when the lease runs out.
   */
  private async lease(cid: string, signal: AbortSignal): Promise<Lease> {
    const key = `chat:${cid}`;
    const owner = randomUUID();
    const until = performance.now() + LEASE_WAIT_MS;
    for (let ms = 500; !(await this.claim(key, owner, LEASE_SECONDS)); ms = Math.min(ms * 1.5, 5_000)) {
      if (performance.now() > until) throw new AgentError("internal", "Another process has been answering this conversation for too long");
      await wait(ms, signal);
    }
    const lost = new AbortController();
    let renewing: Promise<unknown> = Promise.resolve();
    const hold = async () => {
      if (!(await this.claim(key, owner, LEASE_SECONDS))) lost.abort(new AgentError("internal", "Another process took over this conversation"));
      return !lost.signal.aborted;
    };
    const timer = setInterval(() => {
      renewing = hold().catch(() => {}); // tried again in time, and before the answer is sent
    }, LEASE_RENEW_MS);
    return {
      owner,
      signal: AbortSignal.any([signal, lost.signal]),
      hold,
      release: async () => {
        clearInterval(timer);
        await renewing;
        // If this fails, the lease runs out by itself.
        await this.o.server.request("POST", `/v1/ai/agents/${encodeURIComponent(this.o.agentId)}/release`, { key, owner }).catch(() => {});
      },
    };
  }

  /** Null: the agent must not answer here. `handedOver`: it paused the conversation itself, and may still say so. */
  private async state(cid: string, o: { fresh?: boolean; handedOver?: boolean } = {}): Promise<State | null> {
    const { server, agentId, mind } = this.o;
    const [settings, conversation, list] = await Promise.all([
      mind.settings(o.fresh),
      this.conversation(cid),
      server.messages.list(cid, { limit: Math.max(MIN_LISTED, this.o.historyLimit) }),
    ]);
    const { type, members, metadata } = conversation;
    const group = isGroup(conversation, agentId);
    if (!settings.chatEnabled || type === "livestream" || (group && this.o.groups === "never")) return null;
    if (metadata?.[PAUSED] === true && !o.handedOver) return null;
    if (members && !members.some((m) => m.userId === agentId)) return null;
    const all = (list.data as ServerMessage[]).reverse();
    // An answer says up to which message it answers: one that arrived while it was being written is still open.
    const own = all.filter((m) => m.senderId === agentId).map((m) => Number(m.metadata?.["aiAnswered"] ?? m.seq) || 0);
    // What was written while a person had taken over is theirs.
    const answered = Math.max(0, Number(metadata?.[RESUMED]) || 0, this.gaveUp.get(cid) ?? 0, ...own);
    return { settings, group, all, answered };
  }

  /** What is still to be answered. Null: nothing. */
  private async look(cid: string, job: Job): Promise<(State & { open: ServerMessage[]; requests: ServerMessage[] }) | null> {
    const state = await this.state(cid);
    if (!state) return null;
    const { all, answered, group } = state;
    const open: ServerMessage[] = [];
    for (const m of all) if (m.seq > answered && this.isCandidate(m) && !(await this.isAgent(m.senderId))) open.push(m);
    // `upTo`: a later message has its own webhook.
    if (job.upTo !== undefined && (open.at(-1)?.seq ?? 0) > job.upTo) return null;
    const requests = open.filter((m) => Date.parse(m.createdAt) >= job.since && (!group || this.o.groups !== "mention" || this.addressed(m, all)));
    if (requests.length) return { ...state, open, requests };
    remember(this.settled, cid, all.at(-1)?.seq ?? 0);
    return null;
  }

  private async turn(cid: string, job: Job, lease: Lease): Promise<boolean> {
    const { mind } = this.o;
    const { room, tries } = job;
    const { signal } = lease;
    // The process that held the lease before may have answered.
    const now = await this.look(cid, job);
    if (!now || signal.aborted) return false;
    const { settings, group, all, open, requests } = now;
    // Tools and context act for one user, so requests of different people are never answered together.
    const first = requests[0]!;
    const asker = first.senderId;
    const next = requests.find((m) => m.seq > first.seq && m.senderId !== asker);
    const turn = open.filter((m) => !next || m.seq < next.seq);
    const last = turn.at(-1)!;
    if (room) {
      room.listed = all.at(-1)!.seq;
      if (group) room.asker = asker;
    }
    const lock = () => {
      if (room) room.locked = true;
    };
    // Tools act on the world. If an earlier attempt at this request got as far as a tool, none runs again.
    let toolsStarted: Promise<boolean> | null = null;
    const startTools = () => {
      lock();
      return (toolsStarted ??= this.claim(`tools:${cid}:${first.seq}`, lease.owner, TOOLS_SECONDS));
    };

    this.o.typing(cid, true);
    const typing = setInterval(() => this.o.typing(cid, true), TYPING_MS);
    try {
      const user = await mind.user(asker);
      const isOpen = new Set(open.map((m) => m.id));
      const visible = all.filter((m) => !m.deletedAt && m.senderId && !isOpen.has(m.id)).slice(-this.o.historyLimit);
      const speakers = group ? new Speakers() : null;
      // The request comes last. What others said in between is background.
      const background = turn.filter((m) => m.senderId !== asker);
      const messages = await this.toModel([...visible, ...background, ...turn.filter((m) => m.senderId === asker)], speakers);
      let paused = false;
      const { text, metadata } = await this.think({
        messages,
        user,
        asker: speakers?.label(user),
        cid,
        group,
        signal,
        pause: async () => {
          paused = true;
          await this.setPaused(cid, true);
        },
        startTools,
        fallback: settings.fallback ?? FALLBACK_TEXT,
      });
      if (signal.aborted) return false;
      lock();

      // Much can happen while a model writes: a person took over, the agent was removed or switched off, ...
      if (!(await retry(lease.hold, SEND_RETRY_MS, signal))) return true;
      const then = await retry(() => this.state(cid, { fresh: true, handedOver: paused }), SEND_RETRY_MS, signal);
      if (!then) return false;
      if (then.answered >= last.seq) return true;
      // ... or the request was taken back or corrected. After a tool ran, the user must hear about it all the same.
      if (!toolsStarted || mind.ownTools) {
        const byId = new Map(then.all.map((m) => [m.id, m]));
        const oldest = then.all[0]?.seq ?? 0;
        const gone = (m: ServerMessage) => (byId.has(m.id) ? !!byId.get(m.id)!.deletedAt : m.seq >= oldest);
        if (requests.filter((m) => turn.includes(m)).every(gone)) return true;
        const changed = turn.some((m) => m.senderId === asker && (gone(m) || (byId.get(m.id)?.text ?? m.text) !== m.text));
        if (changed && !toolsStarted && tries.restarts < MAX_RESTARTS) {
          tries.restarts++;
          return true;
        }
      }
      if (!(await this.send(cid, text, metadata, last, signal))) return true;
      tries.restarts = 0;
      await this.o.markRead(cid, last.seq, job.env).catch(() => {}); // cosmetic
      return next !== undefined && !paused;
    } finally {
      clearInterval(typing);
      this.o.typing(cid, false);
    }
  }

  /** False: the API refuses this answer, and would refuse it again. */
  private async send(cid: string, text: string, metadata: Record<string, unknown>, last: ServerMessage, signal: AbortSignal): Promise<boolean> {
    const parts = splitText(text, PART_CHARS);
    if (parts.length > MAX_PARTS) {
      parts.length = MAX_PARTS;
      parts[MAX_PARTS - 1] += " …";
      this.o.onError(new AgentError("internal", `An answer was longer than ${MAX_PARTS * PART_CHARS} characters and was cut. Ask the model for shorter answers`));
    }
    return this.sendParts(cid, { parts, from: 0, last, metadata }, signal);
  }

  /** Sends what an earlier attempt could not, unless a person took over in the meantime. */
  private async sendRest(cid: string, signal: AbortSignal): Promise<void> {
    const rest = this.unsent.get(cid);
    if (!rest) return;
    if (await this.state(cid, { fresh: true })) await this.sendParts(cid, rest, signal);
    this.unsent.delete(cid);
  }

  private async sendParts(cid: string, { parts, from, last, metadata }: Answer, signal: AbortSignal): Promise<boolean> {
    const { server, agentId } = this.o;
    for (let i = from; i < parts.length; i++) {
      const clientMsgId = messageId(agentId, cid, last.id, i);
      const body = { senderId: agentId, text: parts[i]!, clientMsgId, metadata: { ...metadata, ai: true, aiAnswered: last.seq } };
      try {
        await retry(() => server.request("POST", path`/v1/conversations/${cid}/messages`, body, { idempotencyKey: clientMsgId }), SEND_RETRY_MS, signal);
      } catch (e) {
        if (transient(e)) {
          if (i > 0) this.unsent.set(cid, { parts, from: i, last, metadata });
          throw e;
        }
        remember(this.gaveUp, cid, last.seq);
        this.o.onError(new AgentError("internal", "ByoTalk refused an answer of the agent", { cause: e }));
        return false;
      }
    }
    return true;
  }

  private async think(r: {
    messages: AgentMessage[];
    user: AgentUser;
    asker?: string;
    cid: string;
    group: boolean;
    signal: AbortSignal;
    pause: () => Promise<void>;
    startTools: () => Promise<boolean>;
    fallback: string;
  }): Promise<Pick<ChatAnswer, "text"> & Pick<Answer, "metadata">> {
    const info: TurnInfo = { channel: "chat", agentId: this.o.agentId, conversationId: r.cid, user: r.user };
    const added: Record<string, unknown> = {};
    let text = "";
    let fallback = false;
    try {
      // The effects of a graph's own tools are not visible, so it never runs twice for one request.
      if (this.o.mind.ownTools && !(await r.startTools())) {
        throw new AgentError("internal", "An answer was interrupted. The model runs its own tools, so it was not asked again");
      }
      for await (const t of this.o.mind.reply({
        info,
        group: r.group,
        asker: r.asker,
        messages: r.messages,
        signal: r.signal,
        pause: r.pause,
        setMetadata: (data) => void Object.assign(added, data),
        onTool: r.startTools,
      })) {
        text += t;
      }
      text = text.trim();
    } catch (e) {
      if (r.signal.aborted) return { text: "", metadata: {} };
      this.o.onError(e instanceof AgentError ? e : new AgentError("internal", "A chat message could not be answered", { cause: e }));
      text = r.fallback;
      fallback = true;
    }
    return { text, metadata: text ? await this.metadata({ ...info, text, fallback }, added, r.signal) : {} };
  }

  /** What the app adds to an answer. A problem with it never holds the answer up. */
  private async metadata(answer: ChatAnswer, added: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { metadata } = this.o;
    let own: Record<string, unknown> | null | undefined;
    try {
      own = typeof metadata === "function" ? await within(Promise.resolve().then(() => metadata(answer)), { signal, ms: METADATA_TIMEOUT_MS }) : metadata;
    } catch (e) {
      if (signal.aborted) return {};
      this.o.onError(new AgentError("internal", "`chat.metadata` failed. The answer was sent without its data", { cause: e }));
    }
    try {
      return checkedMetadata({ ...own, ...added });
    } catch (e) {
      this.o.onError(new AgentError("internal", "The metadata of an answer cannot be sent. The answer was sent without it", { cause: e }));
      return {};
    }
  }

  private addressed(m: ServerMessage, all: ServerMessage[]): boolean {
    return this.named(m) || (!!m.replyTo && all.some((x) => x.id === m.replyTo && x.senderId === this.o.agentId));
  }

  private named(m: ServerMessage): boolean {
    return mentions(m.text ?? "", this.o.name()) || mentions(m.text ?? "", this.o.agentId);
  }

  /** `speakers`: only in groups, where every message starts with the name of its sender. */
  private async toModel(messages: ServerMessage[], speakers: Speakers | null): Promise<AgentMessage[]> {
    const { agentId, mind } = this.o;
    const users = await Promise.all(messages.map((m) => (speakers && m.senderId !== agentId ? mind.user(m.senderId) : null)));
    return messages.map((m, i) => {
      const content = contentOf(m);
      if (m.senderId === agentId) return { id: m.id, role: "assistant", content };
      return { id: m.id, role: "user", content: speakers && content ? speakers.line(users[i]!, content) : content };
    });
  }

  conversation(cid: string): Promise<ServerConversation> {
    return this.o.server.conversations.get(cid);
  }

  private async setPaused(cid: string, paused: boolean): Promise<void> {
    // The API replaces metadata as a whole.
    const { [PAUSED]: before, ...rest } = (await this.conversation(cid)).metadata ?? {};
    if ((before === true) === paused) return;
    await this.o.server.conversations.update(cid, { metadata: paused ? { ...rest, [PAUSED]: true } : rest });
  }
}
