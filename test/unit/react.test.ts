// What useConversation shows: saved messages, messages written at any time, reconnects, sign-out. The hooks themselves
// only read these sources, so no renderer is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat, type ChatOptions } from "../../src/core/chat.js";
import type { Conversation } from "../../src/core/index.js";
import { ConnectionSource, ConversationSession, ConversationsSource, UnreadSource } from "../../src/react/session.js";

type Frame = { t: string; id?: string; d: Record<string, unknown> };

class FakeWS {
  static instances: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor() {
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  get frames(): Frame[] {
    return this.sent.map((s) => JSON.parse(s) as Frame);
  }
  /** The texts of every message.send so far. */
  get texts() {
    return this.frames.filter((f) => f.t === "message.send").map((f) => f.d.text);
  }
  reply(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const socket = () => FakeWS.instances[FakeWS.instances.length - 1]!;

let seq = 0;
/** Answers the oldest unanswered message.send. */
const answered = new Set<string>();
async function ack(error?: { code: string; retryAfterMs?: number }) {
  const f = socket().frames.find((x) => x.t === "message.send" && !answered.has(x.id!))!;
  answered.add(f.id!);
  if (error) socket().reply({ t: "error", re: f.id, ...error });
  else socket().reply({ t: "ack", re: f.id, d: { clientMsgId: f.d.clientMsgId, id: `m${++seq}`, seq, createdAt: new Date().toISOString() } });
  await flush();
}

type Row = { id: string; seq: number; text: string; senderId: string; createdAt: string };
const row = (n: number, text = `t${n}`): Row => ({ id: `s${n}`, seq: n, text, senderId: "u2", createdAt: new Date(n * 1000).toISOString() });

/** What the server has in c1. */
let rows: Row[] = [];
let status = 200;
let down = false;
let gate: Promise<void> | null = null;

async function api(url: string): Promise<Response> {
  const u = new URL(url);
  const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code, headers: { "content-type": "application/json" } });
  if (down) throw new TypeError("Failed to fetch");
  if (u.pathname.startsWith("/v1/conversations/c1")) {
    if (gate) await gate;
    if (status !== 200) return json({ error: { code: status === 404 ? "not_found" : "internal", type: status === 404 ? "not_found" : "server", message: "no" } }, status);
    if (u.pathname.endsWith("/messages")) return json({ data: rows.map((r) => ({ ...r, conversationId: "c1" })), hasMore: false });
    if (!u.pathname.endsWith("/c1")) return json({ data: [], hasMore: false });
    return json({ id: "c1", type: "group", name: "c1", metadata: {}, lastSeq: rows.length, createdAt: new Date().toISOString() });
  }
  return json({ data: [], conversations: [], hasMore: false, nextCursor: null, cursor: "k" });
}

const memory = () => {
  const m = new Map<string, string>();
  return { m, get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
};
const newChat = (o: Partial<ChatOptions> = {}) => new Chat({ env: "env_1", token: () => Promise.resolve("t"), WebSocket: FakeWS as never, logLevel: "silent", ...o });
async function hello(userId = "u1") {
  await flush();
  const ws = socket();
  ws.readyState = 1;
  ws.onopen?.({});
  ws.reply({ t: "hello", d: { userId, connectionId: `x${FakeWS.instances.length}`, heartbeatMs: 25_000 } });
  await flush();
  for (const f of ws.frames) {
    if (f.t === "sync") ws.reply({ t: "ack", re: f.id, d: { conversations: [], removed: [], cursor: "k", fullReload: false } });
    if (f.t === "presence.watch") ws.reply({ t: "ack", re: f.id, d: { states: {} } });
  }
  await settle();
}
/** Requests go through several layers of promises and zero timers. */
async function settle() {
  for (let i = 0; i < 5; i++) {
    await flush();
    await vi.advanceTimersByTimeAsync(1);
  }
}
function connect(chat: Chat) {
  chat.connect().catch(() => {});
}
const open = (chat: Chat, keep = 50) => {
  const s = new ConversationSession(chat, "c1", keep);
  return { s, off: s.subscribe(() => {}), texts: () => s.get().messages.map((m) => m.text), states: () => s.get().messages.map((m) => m.status) };
};
const history = (p: ReturnType<typeof memory>) => [...p.m.keys()].filter((k) => k.includes("history"));

/** An earlier run of the app that saved t1 and t2 for this user. */
async function earlier(p: ReturnType<typeof memory>, userId = "u1") {
  rows = [row(1), row(2)];
  const chat = newChat({ persistence: p });
  connect(chat);
  await hello(userId);
  const { off, texts } = open(chat);
  await settle();
  expect(texts()).toEqual(["t1", "t2"]);
  await vi.advanceTimersByTimeAsync(600);
  off();
  await chat.disconnect();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (u: string | URL) => api(String(u)));
  FakeWS.instances = [];
  answered.clear();
  rows = [];
  status = 200;
  down = false;
  gate = null;
  seq = 100;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a conversation on the screen", () => {
  it("loads, shows new messages and stops listening", async () => {
    rows = [row(1)];
    const chat = newChat();
    connect(chat);
    const { s, off, texts } = open(chat, 0);
    expect(s.get()).toMatchObject({ loading: true, conversation: null });
    await hello();
    await settle();
    expect(s.get()).toMatchObject({ loading: false, saved: false, error: null, connection: "connected" });
    expect(texts()).toEqual(["t1"]);
    s.send({ text: "hi" });
    expect(texts()).toEqual(["t1", "hi"]);
    await settle();
    await ack();
    expect(s.get().messages[1]!.status).not.toBe("sending");
    off();
    const before = s.get();
    (s.get().conversation as Conversation).messages.upsertMany([]);
    s.get().conversation!.send({ text: "later" }).catch(() => {});
    expect(s.get()).toBe(before);
    s.subscribe(() => {});
    expect(texts()).toEqual(["t1", "hi", "later"]);
    await chat.disconnect();
  });

  it("keeps what is written before the conversation is loaded, in order", async () => {
    rows = [row(1)];
    let release = () => {};
    gate = new Promise((r) => (release = r));
    const chat = newChat();
    connect(chat);
    const { s, texts, states } = open(chat, 0);
    s.send({ text: "a" });
    s.send({ text: "b" });
    expect(texts()).toEqual(["a", "b"]);
    await hello();
    await ack();
    expect(texts()).toEqual(["a", "b"]);
    expect(s.get().loading).toBe(true);
    release();
    await settle();
    expect(texts()).toEqual(["t1", "a", "b"]);
    expect(states()[2]).toBe("sending");
    await ack();
    expect(states()).not.toContain("sending");
    await chat.disconnect();
  });

  it("shows a refused message as failed and sends it again", async () => {
    const chat = newChat();
    connect(chat);
    const { s, states } = open(chat, 0);
    await hello();
    await settle();
    s.send({ text: "a" });
    await settle();
    await ack({ code: "forbidden" });
    expect(states()).toEqual(["failed"]);
    s.retry(s.get().messages[0]!.clientMsgId!);
    await settle();
    expect(states()).toEqual(["sending"]);
    await ack();
    expect(s.get().messages).toHaveLength(1);
    expect(states()).not.toContain("failed");
    await chat.disconnect();
  });

  it("tries again after a server error, and says when there is no such conversation", async () => {
    status = 500;
    const chat = newChat();
    connect(chat);
    const { s } = open(chat, 0);
    await hello();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.get()).toMatchObject({ loading: true, error: null });
    status = 200;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.get()).toMatchObject({ loading: false, error: null });
    await chat.disconnect();

    status = 404;
    const other = newChat();
    connect(other);
    const second = open(other, 0);
    await hello();
    await settle();
    expect(second.s.get()).toMatchObject({ loading: false, conversation: null, error: { code: "not_found" } });
    await other.disconnect();
  });

  it("older pages: nothing to load is not an error", async () => {
    const { s } = open(newChat(), 0);
    expect(await s.loadOlder()).toEqual({ messages: [], hasMore: false });
    await s.markRead();
    s.typing();
    s.stopTyping();
  });
});

describe("saved messages", () => {
  it("are shown offline, with what the user writes there, and replaced by the live ones", async () => {
    const p = memory();
    await earlier(p);
    down = true;
    const chat = newChat({ persistence: p, userId: "u1" });
    const { s, texts, states } = open(chat);
    await settle();
    expect(s.get()).toMatchObject({ saved: true, loading: true, error: null });
    expect(texts()).toEqual(["t1", "t2"]);
    s.send({ text: "offline" });
    expect(texts()).toEqual(["t1", "t2", "offline"]);
    expect(states()[2]).toBe("sending");
    await settle();

    down = false;
    rows = [row(1), row(2), row(3)];
    connect(chat);
    await hello();
    await settle();
    expect(s.get()).toMatchObject({ saved: false, loading: false });
    expect(texts()).toEqual(["t1", "t2", "t3", "offline"]);
    await ack();
    expect(states()).not.toContain("sending");
    await chat.disconnect();
  });

  it("a message written offline survives a restart of the app", async () => {
    const p = memory();
    down = true;
    const first = newChat({ persistence: p, userId: "u1" });
    open(first).s.send({ text: "one" });
    await settle();
    const second = newChat({ persistence: p, userId: "u1" });
    const { s, texts } = open(second);
    s.send({ text: "two" });
    await settle();
    expect(texts()).toEqual(["one", "two"]);
    const third = newChat({ persistence: p, userId: "u1" });
    const last = open(third);
    down = false;
    connect(third);
    await hello();
    await settle();
    expect(last.texts()).toEqual(["one", "two"]);
    expect(socket().texts).toEqual(["one"]);
    await third.disconnect();
  });

  it("belong to one user", async () => {
    const p = memory();
    await earlier(p);
    down = true;
    const other = open(newChat({ persistence: p, userId: "u2" }));
    await settle();
    expect(other.texts()).toEqual([]);
    expect(other.s.get().saved).toBe(false);
    const nobody = open(newChat({ persistence: p }));
    await settle();
    expect(nobody.texts()).toEqual([]);
  });

  it("are not kept without the option, and only the newest with it", async () => {
    rows = [row(1), row(2), row(3)];
    for (const [keep, want] of [[0, null], [2, ["t2", "t3"]]] as const) {
      const p = memory();
      const chat = newChat({ persistence: p });
      connect(chat);
      const { off } = open(chat, keep);
      await hello();
      await vi.advanceTimersByTimeAsync(600);
      off();
      await settle();
      const key = history(p).find((k) => k.endsWith("history:c1"));
      expect(key ? (JSON.parse(p.m.get(key)!) as Row[]).map((m) => m.text) : null).toEqual(want);
      await chat.disconnect();
    }
  });

  it("leave the device when the user is not in the conversation any more", async () => {
    const p = memory();
    await earlier(p);
    expect(history(p).length).toBe(2);
    status = 404;
    const chat = newChat({ persistence: p, userId: "u1" });
    connect(chat);
    const { s, texts } = open(chat);
    await hello();
    await settle();
    expect(texts()).toEqual([]);
    expect(s.get().error?.code).toBe("not_found");
    expect(history(p).some((k) => k.endsWith("history:c1"))).toBe(false);
    await chat.disconnect();
  });

  it("leave the device at sign-out, also when a save was waiting", async () => {
    const p = memory();
    rows = [row(1)];
    const chat = newChat({ persistence: p });
    connect(chat);
    const { off } = open(chat);
    await hello();
    await vi.advanceTimersByTimeAsync(600);
    expect(history(p).length).toBe(2);
    void chat.outbox.enqueue(chat.outbox.create("c1", { text: "x" })).catch(() => {});
    await chat.disconnect();
    await chat.clearLocalData();
    off();
    await vi.advanceTimersByTimeAsync(5000);
    expect(history(p)).toEqual([]);
  });

  it("leave the device at sign-out when no hook was used in this run", async () => {
    const p = memory();
    await earlier(p);
    const chat = newChat({ persistence: p, userId: "u1" });
    await chat.clearLocalData();
    expect(history(p)).toEqual([]);
  });

  it("broken storage shows nothing and breaks nothing", async () => {
    const bad = { get: async () => "{oops", set: () => Promise.reject(new Error("full")), delete: () => Promise.reject(new Error("full")) };
    rows = [row(1)];
    const chat = newChat({ persistence: bad, userId: "u1" });
    connect(chat);
    const { texts } = open(chat);
    await hello();
    await vi.advanceTimersByTimeAsync(600);
    expect(texts()).toEqual(["t1"]);
    await chat.disconnect();
  });
});

describe("the other sources", () => {
  it("connection, unread and the list follow the chat", async () => {
    const chat = newChat();
    const connection = new ConnectionSource(chat);
    const unread = new UnreadSource(chat);
    const conversations = new ConversationsSource(chat);
    const offs = [connection, unread, conversations].map((x) => x.subscribe(() => {}));
    expect(connection.get()).toBe("disconnected");
    expect(conversations.get().loading).toBe(true);
    connect(chat);
    await hello();
    await settle();
    expect(connection.get()).toBe("connected");
    expect(conversations.get()).toEqual({ conversations: [], loading: false });
    expect(unread.get().total).toBe(0);
    for (const off of offs) off();
    await chat.disconnect();
    expect(connection.get()).toBe("connected");
    connection.subscribe(() => {});
    expect(connection.get()).toBe("disconnected");
  });
});
