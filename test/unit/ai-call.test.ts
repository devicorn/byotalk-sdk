import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallLink } from "../../src/ai/call.js";
import { loadOpus } from "../../src/ai/opus.js";

type Frame = { t: string; id?: string };

/** A media server whose frames arrive in exactly the order that a test gives. */
function mediaServer(on: Record<string, (id: string) => object[]>) {
  return class {
    readyState = 1;
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    onclose?: (e: { code: number; reason: string }) => void;
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string | Uint8Array) {
      if (typeof raw !== "string") return;
      const { t, id } = JSON.parse(raw) as Frame;
      if (!id) return;
      const frames = on[t]?.(id) ?? [{ t: "ack", re: id, d: {} }];
      // One network packet can hold several frames: no promise runs between them.
      setTimeout(() => frames.forEach((f) => this.onmessage?.({ data: JSON.stringify(f) })), 5);
    }
    close() {
      this.readyState = 3;
    }
  };
}

function link(WS: unknown, more: object = {}) {
  const leave = vi.fn(async () => {});
  const call = new CallLink({
    call: { id: "call_1" }, WS, agentId: "mia", name: "Mia", group: false, history: [],
    caller: { id: "ana", name: "Ana", metadata: {} },
    stt: { kind: "byotalk-stt", name: "fake", transcribe: async () => "" },
    tts: { kind: "byotalk-tts", name: "fake", speak: async function* () { yield new Uint8Array(0); } },
    settings: async () => ({ chatEnabled: true, callsEnabled: true, greeting: "Hello." }),
    think: async function* () { yield "Hello."; },
    user: async (id: string) => ({ id, name: null, metadata: {} }),
    isAgent: async () => false,
    join: async () => ({ url: "ws://localhost:1", token: "t" }),
    leave,
    onError: () => {},
    ...more,
  } as never);
  return { call, leave };
}

const ack = (re: string, d: object = {}) => ({ t: "ack", re, d });
const joined = { t: "peerJoined", d: { userId: "ana" } };
const left = { t: "peerLeft", d: { userId: "ana" } };

describe("who is in the call", () => {
  beforeEach(async () => {
    await loadOpus();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("stays when the caller joins while the agent opens the audio", async () => {
    const { call, leave } = link(mediaServer({ join: (id) => [ack(id, { peers: [] })], audioBridge: (id) => [joined, ack(id)] }));
    void call.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(leave).not.toHaveBeenCalled();
    call.end();
  });

  it("stays when the caller joins in the same packet as the answer to the join", async () => {
    const { call, leave } = link(mediaServer({ join: (id) => [ack(id, { peers: [] }), joined] }));
    void call.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(leave).not.toHaveBeenCalled();
    call.end();
  });

  it.each([
    ["in the same packet as the answer to the join", { join: (id: string) => [ack(id, { peers: ["ana"] }), left] }],
    ["while the agent opens the audio", { join: (id: string) => [ack(id, { peers: ["ana"] })], audioBridge: (id: string) => [left, ack(id)] }],
  ])("leaves when the caller leaves %s", async (_, on) => {
    const { call, leave } = link(mediaServer(on));
    void call.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it("leaves after the longest time a call may take, and not before", async () => {
    const { call, leave } = link(mediaServer({ join: (id) => [ack(id, { peers: ["ana"] })] }), { maxMs: 120_000, silence: { checkInAfterMs: [], hangUpAfterMs: false } });
    void call.start();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(leave).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(leave).toHaveBeenCalledTimes(1);
  });
});
