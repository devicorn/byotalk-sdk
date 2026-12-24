// chat.unread wired to live frames, sync, receipts, markRead, mute and removal (one tracker, docs/unread.md).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../../src/core/chat.js";
import { Conversation } from "../../src/core/conversation.js";
import { memoryPersistence } from "../../src/core/persistence.js";
import type { WireFrame } from "../../src/core/types.js";

class FakeWS {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send() {}
  close() {
    this.readyState = 3;
  }
}

type Internals = {
  convs: Map<string, Conversation>;
  onFrame(f: WireFrame): void;
  runSync(full?: boolean): Promise<void>;
  afterHello(): Promise<void>;
  key(k: string): string;
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const msg = (seq: number, senderId = "bob") => ({ id: `m_${seq}`, seq, senderId, text: "hi", createdAt: new Date(0).toISOString() });
const frame = (cid: string, seq: number, senderId = "bob") => ({ t: "event", cid, seq, e: "message.new", d: { message: msg(seq, senderId) } }) as unknown as WireFrame;
const receipt = (cid: string, userId: string, lastReadSeq: number) => ({ t: "receipt", d: { cid, userId, lastReadSeq } }) as unknown as WireFrame;
const syncReply = (rows: { id: string; lastSeq: number; unreadCount: number }[], fullReload = false) => ({ conversations: rows, removed: [], cursor: "cur", fullReload });

function setup() {
  const persistence = memoryPersistence();
  const chat = new Chat({ env: "env_1", token: "dev:alice", WebSocket: FakeWS as never, persistence });
  const i = chat as unknown as Internals;
  const count = (cid: string) => chat.unread.get().byConversation[cid]?.count ?? 0;
  const materialize = (cid: string, lastSeq = 0) => {
    const conv = new Conversation(chat, { id: cid, type: "group", name: null, lastSeq } as never);
    i.convs.set(cid, conv);
    return conv;
  };
  return { chat, i, count, materialize, persistence };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("chat.unread", () => {
  it("counts a live message from someone else", async () => {
    const { i, count } = setup();
    i.onFrame(frame("c_1", 1));
    await flush();
    expect(count("c_1")).toBe(1);
  });

  it("does not count the user's own message", async () => {
    const { i, count, materialize } = setup();
    const conv = materialize("c_2");
    i.onFrame(frame("c_1", 1, "alice"));
    i.onFrame(frame("c_2", 1, "alice"));
    await flush();
    expect(count("c_1")).toBe(0);
    expect(conv.unreadCount).toBe(0);
  });

  it("does not double count a replay after reconnect", async () => {
    const { chat, i, count, materialize } = setup();
    const conv = materialize("c_2");
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_2", 1));
    await flush();
    vi.spyOn(chat.transport, "request").mockResolvedValue(syncReply([{ id: "c_1", lastSeq: 1, unreadCount: 1 }, { id: "c_2", lastSeq: 2, unreadCount: 2 }]) as never);
    vi.spyOn(chat.rest, "request").mockResolvedValue({ data: [{ type: "message.new", ...{ seq: 1, message: msg(1) } }, { type: "message.new", seq: 2, message: msg(2) }], hasMore: false } as never);
    await i.runSync();
    i.onFrame(frame("c_1", 1)); // the server replays the same live event
    await flush();
    expect(count("c_1")).toBe(1);
    expect(conv.lastSeq).toBe(2);
    expect(conv.unreadCount).toBe(2);
  });

  it("clears the count on an own read receipt from another device", async () => {
    const { i, count } = setup();
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_1", 2));
    i.onFrame(receipt("c_1", "bob", 2)); // someone else's receipt changes nothing
    await flush();
    expect(count("c_1")).toBe(2);
    i.onFrame(receipt("c_1", "alice", 2));
    await flush();
    expect(count("c_1")).toBe(0);
  });

  it("is idempotent for markRead followed by the same receipt", async () => {
    const { chat, i, materialize } = setup();
    const conv = materialize("c_1");
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_1", 2));
    await flush();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    const req = vi.spyOn(chat.transport, "request").mockResolvedValue({ cid: "c_1", lastReadSeq: 2 } as never);
    const done = conv.markRead();
    expect(conv.unreadCount).toBe(0); // optimistic
    await done;
    expect(req).toHaveBeenCalledWith("read", { cid: "c_1", seq: 2 });
    i.onFrame(receipt("c_1", "alice", 2));
    await flush();
    expect(conv.unreadCount).toBe(0);
    i.onFrame(frame("c_1", 3));
    await flush();
    expect(conv.unreadCount).toBe(1);
  });

  it("does not resurrect a count when a sync reply computed before markRead lands after it", async () => {
    const { chat, i, materialize } = setup();
    const conv = materialize("c_1", 2);
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    let answer!: (v: unknown) => void;
    vi.spyOn(chat.transport, "request").mockImplementation(async (op) =>
      op === "sync" ? (new Promise((r) => (answer = r)) as never) : ({ lastReadSeq: 2 } as never),
    );
    conv.unreadCount = 2;
    const sync = i.runSync();
    await conv.markRead(2);
    answer(syncReply([{ id: "c_1", lastSeq: 2, unreadCount: 2 }]));
    await sync;
    expect(conv.unreadCount).toBe(0);
  });

  it("counts a live frame that races an in-flight sync reply", async () => {
    const { chat, i, count } = setup();
    let answer!: (v: unknown) => void;
    vi.spyOn(chat.transport, "request").mockImplementation(() => new Promise((r) => (answer = r)) as never);
    const sync = i.runSync();
    await flush();
    i.onFrame(frame("c_1", 2)); // arrives before the reply, which the server computed at seq 1
    i.onFrame(frame("c_3", 5));
    answer(syncReply([{ id: "c_1", lastSeq: 1, unreadCount: 1 }, { id: "c_3", lastSeq: 5, unreadCount: 3 }]));
    await sync;
    expect(count("c_1")).toBe(2);
    expect(count("c_3")).toBe(3); // the reply already includes seq 5
  });

  it("keeps muted conversations out of totalUnmuted", async () => {
    const { chat, i, materialize } = setup();
    const conv = materialize("c_1");
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_2", 1));
    await flush();
    vi.spyOn(chat.rest, "request").mockResolvedValue(undefined as never);
    await conv.mute();
    await flush();
    expect(chat.unread.get()).toMatchObject({ total: 2, totalUnmuted: 1 });
    await conv.unmute();
    await flush();
    expect(chat.unread.get()).toMatchObject({ total: 2, totalUnmuted: 2 });
  });

  it("drops the count when the user is removed", async () => {
    const { chat, i, count, materialize } = setup();
    materialize("c_2");
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_2", 1));
    await flush();
    i.onFrame({ t: "event", cid: "c_1", seq: 2, e: "member.removed", d: { userId: "alice" } } as unknown as WireFrame);
    i.onFrame({ t: "event", cid: "c_2", seq: 2, e: "member.removed", d: { userId: "alice" } } as unknown as WireFrame);
    await flush();
    expect(count("c_1")).toBe(0);
    expect(count("c_2")).toBe(0);
    expect(chat.unread.get().total).toBe(0);
  });

  it("fires the conversation 'unread' event once per burst", async () => {
    const { chat, i, materialize } = setup();
    const conv = materialize("c_1");
    const seen: number[] = [];
    const states: unknown[] = [];
    conv.on("unread", (n) => seen.push(n));
    chat.unread.subscribe((s) => states.push(s));
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_1", 2));
    i.onFrame(frame("c_1", 3));
    await flush();
    expect(seen).toEqual([3]);
    expect(states).toHaveLength(1);
    i.onFrame(receipt("c_1", "bob", 3)); // no change for alice: no event
    await flush();
    expect(seen).toEqual([3]);
  });

  it("asks for one baseline sync on the first watch", async () => {
    const { chat } = setup();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    const req = vi.spyOn(chat.transport, "request").mockResolvedValue(syncReply([{ id: "c_1", lastSeq: 4, unreadCount: 3 }], true) as never);
    const cb = vi.fn();
    chat.unread.watch(cb);
    chat.unread.watch(() => {});
    await flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(req).toHaveBeenCalledTimes(1);
    expect(req).toHaveBeenCalledWith("sync", { cursor: null }, 10_000);
    expect(cb).toHaveBeenCalledTimes(2); // now, then after the sync
    expect(chat.unread.get().byConversation.c_1?.count).toBe(3);
  });

  it("writes a debounced snapshot and clearLocalData deletes it", async () => {
    const { chat, i, persistence } = setup();
    chat.transport.state = "connected";
    i.onFrame(frame("c_1", 1));
    i.onFrame(frame("c_1", 2));
    await flush();
    expect(await persistence.get(i.key("unread"))).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    const raw = await persistence.get(i.key("unread"));
    expect(JSON.parse(raw!)).toBeTruthy();
    await chat.clearLocalData();
    expect(await persistence.get(i.key("unread"))).toBeNull();
  });

  it("asks for a full sync after a partial own read it cannot count", async () => {
    const { chat, i, count } = setup();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    const req = vi.spyOn(chat.transport, "request").mockResolvedValue(syncReply([{ id: "c_1", lastSeq: 3, unreadCount: 2 }], true) as never);
    for (const seq of [1, 2, 3]) i.onFrame(frame("c_1", seq));
    i.onFrame(receipt("c_1", "alice", 1)); // no confirmed base yet: the tracker cannot tell which seqs remain
    await flush();
    expect(count("c_1")).toBe(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(req).toHaveBeenCalledTimes(1);
    expect(req).toHaveBeenCalledWith("sync", { cursor: null }, 10_000);
    expect(count("c_1")).toBe(2);
  });

  it("leaves no timers behind after disconnect", async () => {
    const { chat, i } = setup();
    chat.transport.state = "connected";
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    for (const seq of [1, 2]) i.onFrame(frame("c_1", seq));
    i.onFrame(receipt("c_1", "alice", 1)); // arms the baseline timer
    await flush();
    expect(vi.getTimerCount()).toBe(2); // snapshot + baseline
    await chat.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loads the snapshot, confirms it with a full sync on hello and drops conversations the reply no longer lists", async () => {
    const { chat, i, count, materialize, persistence } = setup();
    const snapshot = { v: 1, conversations: [{ id: "c_1", count: 5, lastSeq: 5, lastReadSeq: 0, muted: false, baseSeq: 5 }, { id: "c_gone", count: 2, lastSeq: 2, lastReadSeq: 0, muted: false, baseSeq: 2 }] };
    await persistence.set(i.key("unread"), JSON.stringify(snapshot));
    await persistence.set(i.key("cursor"), "c_old");
    const conv = materialize("c_1", 5);
    const gone = materialize("c_gone", 2);
    const r = i as unknown as Record<string, unknown>;
    r.rewatchPresence = async () => {};
    r.rejoinLive = async () => {};
    vi.spyOn(chat.outbox, "flush").mockResolvedValue();
    vi.spyOn(chat.transport, "isOpen", "get").mockReturnValue(true);
    const req = vi.spyOn(chat.transport, "request").mockResolvedValue(syncReply([{ id: "c_1", lastSeq: 6, unreadCount: 1 }], true) as never);
    vi.spyOn(chat.rest, "request").mockResolvedValue({ data: [{ type: "message.new", seq: 6, message: msg(6) }], hasMore: false } as never);
    chat.transport.hello = { userId: "alice" } as never;
    await i.afterHello();
    await flush();
    expect(conv.lastSeq).toBe(6);
    expect(count("c_1")).toBe(1); // the replayed seq 6 is inside the reply's count
    expect(gone.removed).toBe(true);
    expect(i.convs.has("c_gone")).toBe(false);
    expect(chat.unread.get().byConversation.c_gone).toBeUndefined();
    req.mockResolvedValue(syncReply([]) as never);
    await i.afterHello();
    expect(req.mock.calls.map((c) => (c[1] as { cursor: unknown }).cursor)).toEqual([null, "cur"]);
    expect(count("c_1")).toBe(1);
  });
});
