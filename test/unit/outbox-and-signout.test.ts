// Order of sent messages, unsent messages across restarts and sign-outs, disconnect(), and the conversation list
// while events and requests overlap.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat, type ChatOptions } from "../../src/core/chat.js";
import type { ChatError } from "../../src/core/errors.js";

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

let list: Record<string, unknown>[] = [];
let listGate: Promise<void> | null = null;
let listCalls = 0;
let listFails = 0;
const summary = (id: string, lastSeq: number, text: string) => ({ id, type: "group", name: id, metadata: {}, lastSeq, lastReadSeq: 0, unread: 0, lastActivityAt: null, lastMessage: { id: `${id}-${lastSeq}`, text, senderId: "u2" } });

async function api(url: string): Promise<Response> {
  const p = new URL(url).pathname;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  if (p === "/v1/conversations") {
    listCalls++;
    const answer = list;
    if (listGate) await listGate;
    if (listFails-- > 0) return json({ error: { code: "forbidden", type: "authorization", message: "no" } }, 403);
    return json({ data: answer, nextCursor: null });
  }
  if (p === "/v1/conversations/c1") return json({ id: "c1", type: "group", name: "c1", metadata: {}, lastSeq: 0, createdAt: new Date().toISOString() });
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
}
async function signedIn(o: Partial<ChatOptions> = {}, userId = "u1") {
  const chat = newChat(o);
  chat.connect().catch(() => {});
  await hello(userId);
  return chat;
}
const send = (chat: Chat, text: string, cid = "c1") =>
  chat.outbox.enqueue({ clientMsgId: `${cid}-${text}`, cid, payload: { cid, clientMsgId: `${cid}-${text}`, text }, createdAt: Date.now() });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: ChatError) => e.code);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (u: string | URL) => api(String(u)));
  FakeWS.instances = [];
  answered.clear();
  list = [];
  listGate = null;
  listCalls = 0;
  listFails = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sending in order", () => {
  it("sends the next message of a conversation after the answer to the previous one; others do not wait", async () => {
    const chat = await signedIn();
    const all = [send(chat, "a"), send(chat, "b"), send(chat, "x", "c2")];
    await flush();
    expect(socket().texts).toEqual(["a", "x"]);
    await ack();
    expect(socket().texts).toEqual(["a", "x", "b"]);
    await ack();
    await ack();
    expect((await Promise.all(all)).map((m) => m.text)).toEqual(["a", "b", "x"]);
    await chat.disconnect();
  });

  it("a rate-limited message is sent again before the later ones", async () => {
    const chat = await signedIn();
    void send(chat, "a");
    void send(chat, "b");
    await flush();
    await ack({ code: "rate_limited", retryAfterMs: 2_000 });
    expect(socket().texts).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket().texts).toEqual(["a", "a"]);
    await ack();
    expect(socket().texts).toEqual(["a", "a", "b"]);
    await chat.disconnect();
  });

  it("a server error on an open socket is tried again, and does not hold back the others for ever", async () => {
    const chat = await signedIn();
    void send(chat, "a");
    void send(chat, "b");
    await flush();
    for (let i = 0; i < 5; i++) {
      expect(socket().texts).toEqual(Array(i + 1).fill("a"));
      await ack({ code: "internal" });
      // The wait doubles from one second. Stop at the resend: an unanswered one would time out and count as well.
      for (let ms = 0; i < 4 && ms < 40_000 && socket().texts.length < i + 2; ms += 100) await vi.advanceTimersByTimeAsync(100);
    }
    expect(socket().texts.at(-1)).toBe("b");
    await chat.disconnect();
  });

  it("a refused message fails and the next one goes out", async () => {
    const chat = await signedIn();
    const a = code(send(chat, "a"));
    void send(chat, "b");
    await flush();
    await ack({ code: "forbidden" });
    expect(await a).toBe("forbidden");
    expect(socket().texts).toEqual(["a", "b"]);
    await chat.disconnect();
  });

  it("after a lost connection the waiting messages go out once each, in order", async () => {
    const chat = await signedIn();
    const all = Promise.all([send(chat, "a"), send(chat, "b")]);
    await flush();
    socket().onclose?.({ code: 1006, reason: "" });
    await vi.advanceTimersByTimeAsync(5_000);
    await hello();
    expect(socket().texts).toEqual(["a"]);
    await ack();
    await ack();
    expect(socket().texts).toEqual(["a", "b"]);
    await all;
    await chat.disconnect();
  });
});

describe("unsent messages", () => {
  it("show up again after a restart, with their attachments", async () => {
    const persistence = memory();
    const first = await signedIn({ persistence });
    const conv = await first.conversations.get("c1");
    const attachment = { id: "att1", filename: "a.png", mimeType: "image/png", sizeBytes: 3 };
    conv.send({ text: "later", attachments: [attachment as never] }).catch(() => {});
    await flush();
    await first.disconnect();

    const second = await signedIn({ persistence });
    const again = await second.conversations.get("c1");
    expect(again.messages.items).toMatchObject([{ text: "later", status: "sending", senderId: "u1", attachments: [{ id: "att1" }] }]);
    await ack();
    expect(again.messages.items).toMatchObject([{ text: "later", status: "sent" }]);
    await second.disconnect();
  });

  it("are never sent as the next user", async () => {
    const chat = await signedIn();
    const mine = code(send(chat, "secret"));
    await chat.disconnect();
    chat.connect().catch(() => {});
    await hello("u2");
    expect(await mine).toBe("signed_out");
    expect(socket().texts).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket().texts).toEqual([]);
    await chat.disconnect();
  });

  it("are gone after clearLocalData(), in memory too", async () => {
    const persistence = memory();
    const chat = await signedIn({ persistence });
    const mine = code(send(chat, "secret"));
    await flush();
    await chat.clearLocalData();
    await chat.disconnect();
    expect(await mine).toBe("signed_out");
    expect(chat.outbox.size).toBe(0);
    expect([...persistence.m.keys()].filter((k) => k.endsWith(":outbox"))).toEqual([]);
  });
});

describe("disconnect()", () => {
  it("rejects a connect() that has not finished", async () => {
    const chat = newChat();
    const waiting = code(chat.connect());
    await flush();
    await chat.disconnect();
    expect(await waiting).toBe("disconnected");
    expect(chat.connectionState).toBe("disconnected");
  });

  it("stops the retries of a failed list request", async () => {
    const chat = await signedIn();
    listFails = 100;
    socket().reply({ t: "event", e: "conversation.created", cid: "c9", seq: 0, d: {} });
    await flush();
    await chat.disconnect();
    const calls = listCalls;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(listCalls).toBe(calls);
  });
});

describe("the conversation list", () => {
  const texts = (l: { lastMessage: { text: string | null } | null }[]) => l.map((s) => s.lastMessage?.text);

  it("keeps a message that arrives while the list is being fetched", async () => {
    const chat = await signedIn();
    list = [summary("c1", 1, "old")];
    let latest: never[] = [];
    chat.conversations.watch((l) => (latest = l as never));
    await flush();
    expect(texts(latest)).toEqual(["old"]);
    let open!: () => void;
    listGate = new Promise((r) => (open = r));
    socket().reply({ t: "event", e: "conversation.created", cid: "c2", seq: 0, d: {} });
    await flush();
    socket().reply({ t: "event", e: "message.new", cid: "c1", seq: 2, d: { message: { id: "c1-2", text: "new", senderId: "u2", createdAt: new Date().toISOString() } } });
    await flush();
    open();
    await flush();
    expect(texts(latest)).toEqual(["new"]);
    await chat.disconnect();
  });

  it("that did not load is loaded after a reconnect, even when nothing changed", async () => {
    const chat = await signedIn();
    list = [summary("c1", 1, "hi")];
    listFails = 1;
    let latest: never[] = [];
    chat.conversations.watch((l) => (latest = l as never));
    await flush();
    expect(latest).toEqual([]);
    chat.disconnect();
    chat.connect().catch(() => {});
    await hello();
    const sync = socket().frames.find((f) => f.t === "sync");
    if (sync) socket().reply({ t: "ack", re: sync.id, d: { conversations: [], removed: [], cursor: "k2", fullReload: false } });
    await flush();
    expect(texts(latest)).toEqual(["hi"]);
    await chat.disconnect();
  });

  it("an event the list already has does not bring back an old message", async () => {
    const chat = await signedIn();
    list = [summary("c1", 5, "newest")];
    let latest: never[] = [];
    chat.conversations.watch((l) => (latest = l as never));
    await flush();
    socket().reply({ t: "event", e: "message.new", cid: "c1", seq: 3, d: { message: { id: "c1-3", text: "older", senderId: "u2" } } });
    await flush();
    expect(texts(latest)).toEqual(["newest"]);
    socket().reply({ t: "event", e: "message.deleted", cid: "c1", seq: 6, d: { id: "c1-5" } });
    await flush();
    expect(texts(latest)).toEqual([null]);
    await chat.disconnect();
  });
});
