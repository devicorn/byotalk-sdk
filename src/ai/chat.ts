// Answers chat messages (docs/20-AI.md §4.3): collects what is written in a row, answers it once, and never
// answers itself, another agent, or a conversation a person took over.
import { createHash } from "node:crypto";
import type { ServerConversation, ServerMessage } from "../core/conversation.js";
import { path, sleep } from "../core/util.js";
import type { ChatServer } from "../server/index.js";
import { cleanName, type Mind } from "./mind.js";
import { splitText } from "./text.js";
import { AgentError, type AgentMessage, type AgentUser } from "./types.js";

export interface ChatOptions {
  /** In group conversations, answer `"mention"` (messages with the agent's name, or replies to it), `"all"` or `"never"`. Default `"mention"`. */
  groups?: "mention" | "all" | "never";
  /** Messages sent within this time are answered together. Default 1000. */
  collectMs?: number;
  /** How many earlier messages the model sees, at most 100. Default 30. */
  historyLimit?: number;
  /** After a restart, messages up to this age are still answered. Default 5. */
  catchUpMinutes?: number;
}

/** In the metadata of a conversation: a person took over. */
export const PAUSED = "aiPaused";
const MAX_COLLECT_MS = 8_000;
const MAX_RESTARTS = 3;
const CLAIM_SECONDS = 120;
const AGENTS_TTL_MS = 60_000;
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
  running: boolean;
  again: boolean;
  restarts: number;
  failures: number;
}

export interface ChatEngineOptions extends Required<ChatOptions> {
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
export const mentions = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(name)}(?![\\p{L}\\p{N}_])`, "iu").test(text);

/** The same id for the same answer: a retry or a second process cannot send it twice. */
function messageId(...parts: (string | number)[]): string {
  const h = createHash("sha256").update(parts.join("\n")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class ChatEngine {
  private readonly rooms = new Map<string, Room>();
  private readonly running = new Set<Promise<void>>();
  private agents: { ids: Promise<Set<string>>; at: number } | null = null;
  private stopped = false;

  constructor(private readonly o: ChatEngineOptions) {}

  onMessage(cid: string, m: ServerMessage): void {
    if (this.stopped || !this.isCandidate(m)) return;
    const room = this.room(cid);
    if (room.running) {
      if (room.controller && !room.locked && room.restarts < MAX_RESTARTS) {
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

  /** Conversations that got messages while the agent was away. */
  async catchUp(): Promise<void> {
    const { data } = await this.o.server.request<{ data: ServerConversation[] }>("GET", "/v1/conversations", undefined, { query: { userId: this.o.agentId, limit: 50 } });
    const since = Date.now() - this.o.catchUpMinutes * 60_000;
    for (const c of data as (ServerConversation & { unreadCount?: number; lastMessage?: ServerMessage | null })[]) {
      const last = c.lastMessage;
      if (last && c.unreadCount && Date.parse(last.createdAt) >= since) this.onMessage(c.id, last);
    }
  }

  /** For `message.created` webhooks. Resolves when the message was answered, or needs no answer. */
  async handle(cid: string, m: ServerMessage, env: string): Promise<void> {
    if (!this.isCandidate(m)) return;
    await sleep(this.o.collectMs);
    await this.track(this.answer(cid, { room: null, signal: new AbortController().signal, upTo: m.seq, env }));
  }

  /** Answers in progress are finished if they take less than `graceMs`. */
  async stop(graceMs: number): Promise<void> {
    this.stopped = true;
    for (const r of this.rooms.values()) {
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
    }
    const cut = setTimeout(() => {
      for (const r of this.rooms.values()) r.controller?.abort();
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
    return Promise.all((data as ServerMessage[]).reverse().filter((m) => !m.deletedAt && m.senderId).map((m) => this.toModel(m, group)));
  }

  async isAgent(userId: string): Promise<boolean> {
    if (!this.agents || performance.now() - this.agents.at > AGENTS_TTL_MS) {
      const ids = this.o.server.request<{ data: { agentId: string }[] }>("GET", "/v1/ai/agents").then((r) => new Set(r.data.map((a) => a.agentId)));
      this.agents = { ids, at: performance.now() };
      ids.catch(() => (this.agents = null));
    }
    return (await this.agents.ids).has(userId);
  }

  private isCandidate(m: ServerMessage): boolean {
    return !!m.senderId && m.senderId !== this.o.agentId && !m.deletedAt && m.metadata?.["ai"] !== true;
  }

  private room(cid: string): Room {
    let r = this.rooms.get(cid);
    if (!r) {
      r = { timer: null, collectingSince: 0, typingUntil: 0, controller: null, locked: false, running: false, again: false, restarts: 0, failures: 0 };
      this.rooms.set(cid, r);
    }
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
    Object.assign(room, { running: true, again: false, locked: false, controller, typingUntil: 0 });
    try {
      await this.answer(cid, { room, signal: controller.signal });
    } catch (e) {
      if (!controller.signal.aborted) this.o.onError(e instanceof AgentError ? e : new AgentError("internal", "A chat message could not be answered", { cause: e }));
      // Usually the API was briefly unreachable. Once the answer is claimed, a second run ends at the claim.
      if (!controller.signal.aborted && room.failures++ < 2) room.again = true;
    }
    room.running = false;
    room.controller = null;
    if (!controller.signal.aborted) room.restarts = 0;
    if (room.again && !this.stopped) this.collect(cid, room);
    else this.rooms.delete(cid);
  }

  private async answer(cid: string, o: { room: Room | null; signal: AbortSignal; upTo?: number; env?: string }): Promise<void> {
    const { server, agentId, mind } = this.o;
    const { room, signal } = o;
    const settings = await mind.settings();
    if (!settings.chatEnabled) return;
    const conversation = await this.conversation(cid);
    if (conversation.type === "livestream" || conversation.metadata?.[PAUSED] === true) return;
    const group = conversation.type === "group";
    if (group && this.o.groups === "never") return;

    const { data } = await server.messages.list(cid, { limit: this.o.historyLimit });
    const all = (data as ServerMessage[]).reverse();
    // An answer says up to which message it answers: one that arrived while it was being written is still open.
    const own = all.filter((m) => m.senderId === agentId).at(-1);
    const answered = own ? Number(own.metadata?.["aiAnswered"] ?? own.seq) : 0;
    const open: ServerMessage[] = [];
    for (const m of all) if (m.seq > answered && this.isCandidate(m) && !(await this.isAgent(m.senderId))) open.push(m);
    const last = open.at(-1);
    // `upTo`: a later message has its own webhook.
    if (!last || (o.upTo !== undefined && last.seq > o.upTo)) return;
    if (group && this.o.groups === "mention" && !open.some((m) => this.addressed(m, all))) return;
    if (signal.aborted) return;
    const { claimed } = await server.request<{ claimed: boolean }>("POST", `/v1/ai/agents/${encodeURIComponent(agentId)}/claim`, {
      key: `chat:${cid}:${last.seq}`,
      ttlSeconds: CLAIM_SECONDS,
    });
    if (!claimed) return;

    this.o.typing(cid, true);
    const typing = setInterval(() => this.o.typing(cid, true), TYPING_MS);
    try {
      const user = await mind.user(last.senderId);
      const isOpen = new Set(open.map((m) => m.id));
      const visible = all.filter((m) => !m.deletedAt && m.senderId);
      const messages = await Promise.all([...visible.filter((m) => !isOpen.has(m.id)), ...open].map((m) => this.toModel(m, group)));
      let paused = false;
      const text = await this.think({
        messages,
        user,
        cid,
        group,
        signal,
        pause: async () => {
          paused = true;
          await this.setPaused(cid, true);
        },
        onTool: () => {
          if (room) room.locked = true;
        },
        fallback: settings.fallback ?? FALLBACK_TEXT,
        locked: () => {
          if (room) room.locked = true;
        },
      });
      if (signal.aborted) return;
      if (room) room.locked = true;
      // Somebody may have taken over while the model was writing.
      if (!paused && (await this.conversation(cid)).metadata?.[PAUSED] === true) return;
      const parts = splitText(text, PART_CHARS).slice(0, MAX_PARTS);
      for (const [i, part] of parts.entries()) {
        const clientMsgId = messageId(agentId, cid, last.id, i);
        await server.request(
          "POST",
          path`/v1/conversations/${cid}/messages`,
          { senderId: agentId, text: part, clientMsgId, metadata: { ai: true, aiAnswered: last.seq } },
          { idempotencyKey: clientMsgId },
        );
      }
      await this.o.markRead(cid, last.seq, o.env).catch(() => {}); // cosmetic
    } finally {
      clearInterval(typing);
      this.o.typing(cid, false);
    }
  }

  private async think(r: {
    messages: AgentMessage[];
    user: AgentUser;
    cid: string;
    group: boolean;
    signal: AbortSignal;
    pause: () => Promise<void>;
    onTool: () => void;
    locked: () => void;
    fallback: string;
  }): Promise<string> {
    // The effects of a graph's own tools are not visible, so it is never started over.
    if (this.o.mind.ownTools) r.locked();
    try {
      let text = "";
      for await (const t of this.o.mind.reply({
        info: { channel: "chat", agentId: this.o.agentId, conversationId: r.cid, user: r.user },
        group: r.group,
        messages: r.messages,
        signal: r.signal,
        pause: r.pause,
        onTool: r.onTool,
      })) {
        text += t;
      }
      return text.trim();
    } catch (e) {
      if (r.signal.aborted) return "";
      this.o.onError(e instanceof AgentError ? e : new AgentError("internal", "A chat message could not be answered", { cause: e }));
      return r.fallback;
    }
  }

  private addressed(m: ServerMessage, all: ServerMessage[]): boolean {
    if (mentions(m.text ?? "", this.o.name()) || mentions(m.text ?? "", this.o.agentId)) return true;
    return !!m.replyTo && all.some((x) => x.id === m.replyTo && x.senderId === this.o.agentId);
  }

  private async toModel(m: ServerMessage, group: boolean): Promise<AgentMessage> {
    if (m.senderId === this.o.agentId) return { id: m.id, role: "assistant", content: contentOf(m) };
    const content = contentOf(m);
    if (!group || !content) return { id: m.id, role: "user", content };
    return { id: m.id, role: "user", content: `${cleanName((await this.o.mind.user(m.senderId)).name, m.senderId)}: ${content}` };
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
