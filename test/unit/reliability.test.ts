// Connection and sync reliability: token-provider failures, duplicate sockets, listener cleanup, catch-up retries,
// send timeouts, unread counts and the connected state (audit fixes for 0.3.1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../src/core/auth.js";
import { Chat } from "../../src/core/chat.js";
import { Conversation, toMessage } from "../../src/core/conversation.js";
import { ChatError } from "../../src/core/errors.js";
import { MessageStore } from "../../src/core/store.js";
import { Transport } from "../../src/core/transport.js";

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
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const newTransport = (source: ConstructorParameters<typeof AuthManager>[0]) =>
  new Transport({ realtimeUrl: "wss://rt.test", env: "env_1", sdk: "js/test", auth: new AuthManager(source), WebSocket: FakeWS as never });

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.instances = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Transport token provider", () => {
  it("retries a provider that throws a plain error instead of failing", async () => {
    const provider = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("tok");
    const t = newTransport(provider);
    const errors: ChatError[] = [];
    t.on("error", (e: ChatError) => errors.push(e));
    t.start();
    await flush();
    expect(t.state).toBe("reconnecting");
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(FakeWS.instances).toHaveLength(1);
    t.stop();
  });

  it("fails on an explicit authentication error and removes the online listeners", async () => {
    const add = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal("addEventListener", add);
    vi.stubGlobal("removeEventListener", remove);
    const t = newTransport(() => Promise.reject(new ChatError({ code: "token_invalid", type: "authentication", message: "no" })));
    t.on("error", () => {});
    t.start();
    await flush();
    expect(t.state).toBe("failed");
    expect(add).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it("reconnectNow() while a token fetch is in flight does not open a second socket", async () => {
    let release!: (t: string) => void;
    const provider = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise<string>((r) => (release = r)));
    const t = newTransport(provider);
    t.on("error", () => {});
    t.start();
    await flush();
    await vi.advanceTimersByTimeAsync(600); // backoff timer fired: open() waits for the token
    expect(provider).toHaveBeenCalledTimes(2);
    t.reconnectNow();
    t.reconnectNow();
    release("tok");
    await flush();
    expect(FakeWS.instances).toHaveLength(1);
    t.reconnectNow(); // handshake under way
    expect(FakeWS.instances).toHaveLength(1);
    t.stop();
  });
});

describe("AuthManager", () => {
  it("rejects a secret key returned by the token provider", async () => {
    const auth = new AuthManager(() => Promise.resolve("sk_live_abc"));
    await expect(auth.get()).rejects.toMatchObject({ code: "invalid_request", type: "authentication" });
    await expect(auth.get()).rejects.not.toHaveProperty("message", "sk_live_abc");
  });
});

const newChat = () => new Chat({ env: "env_1", token: "dev:alice", WebSocket: FakeWS as never });
type Internals = {
  convs: Map<string, Conversation>;
  runSync(): Promise<void>;
  afterHello(): Promise<void>;
  outbox: { enqueue(e: unknown): Promise<unknown> };
};
const ev = (seq: number) => ({ seq, type: "message.new", message: { id: `m_${seq}`, seq, senderId: "bob", text: "hi", createdAt: new Date(0).toISOString() } });

describe("Conversation catch-up", () => {
  it("does not reject unhandled and retries held events on a timer", async () => {
    const chat = newChat();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    vi.spyOn(chat.transport, "send").mockImplementation(() => true as never);
    const rest = vi
      .spyOn(chat.rest, "request")
      .mockRejectedValueOnce(new ChatError({ code: "network", message: "down" }))
      .mockResolvedValue({ data: [ev(1)], hasMore: false } as never);
    const conv = new Conversation(chat, { id: "c_1", type: "group", name: null, lastSeq: 0 } as never);
    conv.applyEvent(2, "message.new", ev(2));
    await flush();
    expect(conv.lastSeq).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(rest).toHaveBeenCalledTimes(2);
    expect(conv.lastSeq).toBe(2);
  });

  const page = (...data: unknown[]) => ({ data, hasMore: false }) as never;
  const server = { id: "c_1", type: "group", name: "New", metadata: { a: 1 }, lastSeq: 9, members: [{ userId: "bob", role: "owner" }] };
  const message = (seq: number) => ev(seq).message;
  const openChat = () => {
    const chat = newChat();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    vi.spyOn(chat.transport, "send").mockImplementation(() => true as never);
    return { chat, conv: new Conversation(chat, { id: "c_1", type: "group", name: "Old", lastSeq: 0, members: [{ userId: "bob", role: "member" }] } as never) };
  };

  it("does not ask while offline", async () => {
    const chat = newChat();
    const rest = vi.spyOn(chat.rest, "request").mockRejectedValue(new ChatError({ code: "network", message: "down" }));
    const conv = new Conversation(chat, { id: "c_1", type: "group", name: null, lastSeq: 0 } as never);
    conv.applyEvent(2, "message.new", ev(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rest).toHaveBeenCalledTimes(1);
  });

  it("reloads the conversation when the server never fills a gap, and takes over name, metadata and roles", async () => {
    const { chat, conv } = openChat();
    const rest = vi.spyOn(chat.rest, "request").mockImplementation(async (_m, p) => (p.endsWith("/events") ? page() : p.endsWith("/messages") ? page(message(9)) : (server as never)));
    const updated = vi.fn();
    conv.on("updated", updated);
    conv.applyEvent(5, "message.new", ev(5));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rest.mock.calls.filter(([, p]) => p.endsWith("/events"))).toHaveLength(3);
    expect(conv).toMatchObject({ lastSeq: 9, name: "New", metadata: { a: 1 }, members: [{ userId: "bob", role: "owner" }] });
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it("keeps the messages on screen when a reload fails, and tries again", async () => {
    const { chat, conv } = openChat();
    conv.applyEvent(1, "message.new", ev(1));
    let down = true;
    vi.spyOn(chat.rest, "request").mockImplementation(async (_m, p) => {
      if (down) throw new ChatError({ code: "network", message: "down" });
      return p.endsWith("/messages") ? page(message(9)) : (server as never);
    });
    await expect(conv.resync()).rejects.toMatchObject({ code: "network" });
    expect(conv.messages.items).toHaveLength(1);
    down = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(conv.messages.items.map((m) => m.seq)).toEqual([9]);
  });

  it("stops after an error that cannot get better", async () => {
    const { chat, conv } = openChat();
    const rest = vi.spyOn(chat.rest, "request").mockRejectedValue(new ChatError({ code: "forbidden", type: "permission", status: 403, message: "no" } as never));
    await expect(conv.resync()).rejects.toMatchObject({ code: "forbidden" });
    const calls = rest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rest).toHaveBeenCalledTimes(calls);
  });

  it("marks as read over HTTP when the socket drops before the answer", async () => {
    const { chat, conv } = openChat();
    vi.spyOn(chat.transport, "request").mockRejectedValue(new ChatError({ code: "network", message: "closed" }));
    const rest = vi.spyOn(chat.rest, "request").mockResolvedValue({ lastReadSeq: 4 } as never);
    await conv.markRead(4);
    expect(rest).toHaveBeenCalledWith("POST", "/v1/conversations/c_1/read", { body: { seq: 4 } });
  });

  it("a throwing listener does not stop the others or the sync", () => {
    const { conv } = openChat();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen = vi.fn();
    conv.on("updated", () => {
      throw new Error("app bug");
    });
    conv.on("updated", seen);
    conv.applyEvent(1, "conversation.updated", { changes: { name: "N" } } as never);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(conv.lastSeq).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("Chat sync", () => {
  it("does not double count unread after a reconnect replay", async () => {
    const chat = newChat();
    const conv = new Conversation(chat, { id: "c_1", type: "group", name: null, lastSeq: 0 } as never);
    (chat as unknown as Internals).convs.set("c_1", conv);
    vi.spyOn(chat.transport, "request").mockResolvedValue({ conversations: [{ id: "c_1", lastSeq: 1, unreadCount: 1 }], removed: [], cursor: "x", fullReload: false } as never);
    vi.spyOn(chat.rest, "request").mockImplementation(async (_m, p) =>
      (String(p).includes("/events") ? { data: [ev(1)], hasMore: false } : { data: [], hasMore: false }) as never,
    );
    await (chat as unknown as Internals).runSync();
    expect(conv.lastSeq).toBe(1);
    expect(conv.unreadCount).toBe(1);
  });

  it("keeps the count across a second sync that replays the same events", async () => {
    const chat = newChat();
    const conv = new Conversation(chat, { id: "c_1", type: "group", name: null, lastSeq: 0 } as never);
    (chat as unknown as Internals).convs.set("c_1", conv);
    const req = vi
      .spyOn(chat.transport, "request")
      .mockResolvedValue({ conversations: [{ id: "c_1", lastSeq: 2, unreadCount: 2 }], removed: [], cursor: "x", fullReload: false } as never);
    vi.spyOn(chat.rest, "request").mockResolvedValue({ data: [ev(1), ev(2)], hasMore: false } as never);
    await (chat as unknown as Internals).runSync();
    conv.applyEvent(2, "message.new", { message: ev(2).message }); // a live duplicate after the catch-up
    await (chat as unknown as Internals).runSync();
    await flush();
    expect(req.mock.calls.map((c) => (c[1] as { cursor: unknown }).cursor)).toEqual([null, "x"]); // no cursor yet, then the reply's cursor
    expect(conv.lastSeq).toBe(2);
    expect(conv.unreadCount).toBe(2);
    expect(chat.unread.get().total).toBe(2);
  });

  it("stays out of 'connected' when the socket dropped during the sync", async () => {
    const chat = newChat();
    const i = chat as unknown as Internals & Record<string, unknown>;
    i.runSync = async () => {};
    i.rewatchPresence = async () => {};
    i.rejoinLive = async () => {};
    vi.spyOn(chat.outbox, "flush").mockResolvedValue();
    const open = vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(false);
    let resolved = false;
    void chat.connect().then(() => (resolved = true));
    chat.transport.stop(); // connect() started the transport; keep it from reaching the network
    chat.transport.hello = { userId: "alice" } as never;
    await i.afterHello();
    expect(chat.transport.state).not.toBe("connected");
    expect(resolved).toBe(false);
    open.mockReturnValue(true);
    await i.afterHello();
    expect(chat.transport.state).toBe("connected");
    await flush();
    expect(resolved).toBe(true);
  });
});

describe("Outbox", () => {
  it("resends with the same clientMsgId after a send timeout on an open socket", async () => {
    const chat = newChat();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    vi.spyOn(chat.transport, "send").mockImplementation(() => true as never);
    const request = vi
      .spyOn(chat.transport, "request")
      .mockRejectedValueOnce(new ChatError({ code: "timeout", type: "network", message: "message.send timed out" }))
      .mockResolvedValue({ clientMsgId: "p1", id: "m1", seq: 1, createdAt: new Date(0).toISOString() } as never);
    const sent = (chat as unknown as Internals).outbox.enqueue({ clientMsgId: "p1", cid: "c_1", payload: { clientMsgId: "p1", text: "x" }, createdAt: Date.now() });
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]![1]).toMatchObject({ clientMsgId: "p1" });
    await expect(sent).resolves.toMatchObject({ id: "m1", clientMsgId: "p1" });
  });
});

describe("Message window", () => {
  const msgs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => toMessage({ ...ev(from + i).message, version: 1 } as never));

  it("keeps 500 live messages, and grows only for pages the user scrolled back to", () => {
    const store = new MessageStore();
    store.upsertMany(msgs(101, 700));
    expect([store.items.length, store.items[0]!.seq, store.trimmed]).toEqual([500, 201, true]);
    store.upsertMany(msgs(151, 200), true);
    expect([store.items.length, store.items[0]!.seq, store.trimmed]).toEqual([550, 151, false]);
    store.upsertMany(msgs(701, 710));
    expect([store.items.length, store.items[0]!.seq, store.trimmed]).toEqual([550, 161, true]);
    store.clear();
    store.upsertMany(msgs(1, 600));
    expect(store.items).toHaveLength(500);
  });
});

describe("REST", () => {
  it("treats a page that is not JSON as an error, not as an empty answer", async () => {
    const chat = newChat();
    vi.stubGlobal("fetch", async () => new Response("<html>Sign in to Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const result = chat.rest.request("GET", "/v1/me").then(
      () => "ok",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    vi.unstubAllGlobals();
    expect(await result).toBeInstanceOf(ChatError);
  });

  it("gives up on a server that accepts the request and never answers", async () => {
    const chat = newChat();
    vi.stubGlobal("fetch", (_u: string, o: RequestInit) => new Promise((_, no) => o.signal!.addEventListener("abort", () => no(new Error("aborted")))));
    const result = chat.rest.request("POST", "/v1/x", { body: {} }).then(
      () => "ok",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(300_000);
    vi.unstubAllGlobals();
    expect(await result).toBeInstanceOf(ChatError);
  });
});
