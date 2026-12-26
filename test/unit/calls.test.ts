// byotalk/calls without a server: the cases that need exact timing (cancel, lost devices, lost network).
import { FakeMediaStreamTrack } from "fake-mediastreamtrack";
import * as fakeParameters from "mediasoup-client/fakeParameters";
import { FakeHandler } from "mediasoup-client/handlers/FakeHandler";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Call, CallClient, type CallInfo } from "../../src/calls/index.js";
import type { Chat } from "../../src/core/index.js";

type Handler = (...a: unknown[]) => void;
const flush = async (n = 40) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const until = async (fn: () => unknown) => {
  for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(fn()).toBeTruthy();
};

/** The media server's end of the signaling socket. */
class MediaSocket {
  static all: MediaSocket[] = [];
  /** Never opens (a network that drops packets). */
  static stuck = false;
  static refuse = new Set<string>();
  /** Who is already in the call when this device joins. */
  static peers: string[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: Handler | null = null;
  onclose: Handler | null = null;
  onerror: Handler | null = null;
  onmessage: Handler | null = null;
  constructor() {
    MediaSocket.all.push(this);
    if (!MediaSocket.stuck) queueMicrotask(() => this.readyState === 0 && ((this.readyState = 1), this.onopen?.()));
  }
  send(raw: string) {
    const { t, id } = JSON.parse(raw);
    this.sent.push(t);
    if (!id || MediaSocket.refuse.has(t)) return;
    const d =
      t === "join"
        ? { routerRtpCapabilities: fakeParameters.generateRouterRtpCapabilities(), peers: MediaSocket.peers }
        : t === "createTransport"
          ? fakeParameters.generateTransportRemoteParameters()
          : t === "produce"
            ? { id: `producer-${id}` }
            : t === "restartIce"
              ? { iceParameters: { usernameFragment: "u", password: "p" } }
              : {};
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: "ack", re: id, d }) }));
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code, reason: "" }));
  }
}

const info = (id: string, over: Partial<CallInfo> = {}) =>
  ({
    id,
    conversationId: "c1",
    kind: "audio",
    status: "ringing",
    createdBy: "me",
    participants: [
      { userId: "me", state: "joined" },
      { userId: "you", state: "ringing" },
    ],
    ...over,
  }) as unknown as CallInfo;

const clients: CallClient[] = [];

function setup() {
  const frames = new Map<string, Handler[]>();
  const rpcs: string[] = [];
  const tracks: FakeMediaStreamTrack[] = [];
  const s = {
    rpcs,
    tracks,
    callId: "call1",
    /** Calls the server lists as live. */
    known: new Map<string, CallInfo>(),
    /** Replaces the permission prompt. */
    prompt: async () => {},
    /** Runs before the server answers `call.start`. */
    beforeStart: async () => {},
    /** What chat.disconnect() does first. */
    disconnect: () => chat.closers.forEach((close) => close()),
    listeners: () => [...frames.values()].flat().length + chat.closers.size,
    fire: (event: string, d?: unknown) => frames.get(event)?.forEach((f) => f(d)),
    live: () => tracks.filter((t) => t.readyState === "live"),
    client: undefined as unknown as CallClient,
  };
  const media = { url: "ws://localhost:1", token: "t", iceServers: [] };
  const chat = {
    userId: "me",
    closers: new Set<() => void>(),
    transport: {
      isOpen: true,
      state: "connected",
      on: (e: string, cb: Handler) => {
        frames.set(e, [...(frames.get(e) ?? []), cb]);
        return () => void frames.set(e, frames.get(e)!.filter((x) => x !== cb));
      },
      request: async (t: string, d: { callId?: string }) => {
        rpcs.push(t);
        if (t === "call.start") {
          await s.beforeStart();
          return { call: info(s.callId), created: true, media };
        }
        if (t === "call.join") return { call: info(d.callId!, { status: "active" }), media };
        return { call: info(d.callId!, { status: "ended" }) };
      },
    },
    rest: { request: async (_: string, path: string) => (path === "/v1/calls" ? { data: [...s.known.values()] } : s.known.get(path.split("/")[3]!) ?? info(path.split("/")[3]!)) },
  };
  const open = (kind: "audio" | "video") => {
    const t = new FakeMediaStreamTrack({ kind });
    tracks.push(t);
    return t;
  };
  s.client = new CallClient(chat as unknown as Chat, {
    WebSocket: MediaSocket as never,
    device: { handlerFactory: FakeHandler.createFactory(fakeParameters) },
    mediaDevices: {
      getUserMedia: async (c?: MediaStreamConstraints) => {
        await s.prompt();
        const a = c?.audio ? [open("audio")] : [];
        const v = c?.video ? [open("video")] : [];
        return { getAudioTracks: () => a, getVideoTracks: () => v, getTracks: () => [...a, ...v] } as unknown as MediaStream;
      },
    },
  });
  clients.push(s.client);
  return s;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

async function ringing(s: ReturnType<typeof setup>, id = "in1"): Promise<Call> {
  const got = new Promise<Call>((r) => s.client.on("incoming", r));
  const call = info(id, { createdBy: "you", participants: [{ userId: "you", state: "joined" }, { userId: "me", state: "ringing" }] as never });
  s.known.set(id, call);
  s.fire("frame", { t: "call", d: { call } });
  return got;
}

/** FakeHandler has no network: report the connection state by hand. */
const transports = (call: Call) => {
  const c = call as unknown as { sendT: never; recvT: never };
  return [c.sendT, c.recvT] as unknown as { handler?: unknown; restartIce: () => Promise<void> }[];
};
const report = (call: Call, state: string) =>
  (call as unknown as { onTransportState(t: unknown, s: string): void }).onTransportState(transports(call)[0], state);

afterEach(async () => {
  vi.useRealTimers();
  MediaSocket.stuck = false;
  MediaSocket.refuse.clear();
  MediaSocket.peers = [];
  for (const c of clients.splice(0)) c.active?.finish();
  MediaSocket.all = [];
});

describe("cancelling a call that is starting", () => {
  it("during the permission prompt: nobody is rung and the microphone is released", async () => {
    const s = setup();
    const g = gate();
    s.prompt = () => g.wait;
    const stop = new AbortController();
    const start = s.client.start("c1", { signal: stop.signal });
    stop.abort();
    await expect(start).rejects.toMatchObject({ code: "cancelled" });
    g.open();
    await until(() => s.tracks.length === 1);
    await flush();
    expect(s.live()).toEqual([]);
    expect(s.rpcs).toEqual([]);
  });

  it("while the server creates the call: it is hung up", async () => {
    const s = setup();
    const g = gate();
    s.beforeStart = () => g.wait;
    const stop = new AbortController();
    const start = s.client.start("c1", { signal: stop.signal });
    await until(() => s.rpcs.includes("call.start"));
    stop.abort();
    g.open();
    await expect(start).rejects.toMatchObject({ code: "cancelled" });
    expect(s.rpcs).toEqual(["call.start", "call.leave"]);
    expect(s.live()).toEqual([]);
    expect(s.client.active).toBeNull();
  });

  it("while the media server does not answer: it ends at once, not after the timeout", async () => {
    MediaSocket.stuck = true;
    const s = setup();
    const stop = new AbortController();
    const start = s.client.start("c1", { signal: stop.signal });
    await until(() => MediaSocket.all.length === 1);
    stop.abort();
    await expect(start).rejects.toMatchObject({ code: "cancelled" });
    expect(s.rpcs.filter((r) => r === "call.leave")).toHaveLength(1);
    expect(s.live()).toEqual([]);
  });

  it("an already aborted signal does nothing; the next start works", async () => {
    const s = setup();
    await expect(s.client.start("c1", { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "cancelled" });
    expect(s.tracks).toEqual([]);
    const call = await s.client.start("c1");
    expect(s.client.active).toBe(call);
  });
});

describe("starting and answering", () => {
  it("two quick taps give one call and one open microphone", async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.client.start("c1"), s.client.start("c1")]);
    expect(b).toBe(a);
    expect(s.live()).toHaveLength(1);
    expect(s.rpcs).not.toContain("call.leave");
  });

  it("two quick taps on the answer button join once", async () => {
    const s = setup();
    const call = await ringing(s);
    const g = gate();
    s.prompt = () => g.wait;
    const taps = [call.accept(), call.accept()];
    await flush();
    expect(call.state).toBe("connecting");
    await call.leave();
    g.open();
    for (const tap of taps) await expect(tap).rejects.toMatchObject({ code: "call_ended" });
    expect(s.tracks).toHaveLength(1);
    expect(s.live()).toEqual([]);
  });

  it("chat.disconnect() hangs up and releases the microphone", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    s.disconnect();
    await flush();
    expect(call.state).toBe("ended");
    expect(s.rpcs).toContain("call.leave");
    expect(s.live()).toEqual([]);
  });

  it("chat.disconnect() during the microphone prompt: nobody is rung", async () => {
    const s = setup();
    const g = gate();
    s.prompt = () => g.wait;
    const start = s.client.start("c1");
    await flush();
    s.disconnect();
    g.open();
    await expect(start).rejects.toMatchObject({ code: "cancelled" });
    expect(s.rpcs).toEqual([]);
    expect(s.live()).toEqual([]);
  });

  it("dispose() hangs up and stops listening", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    await s.client.dispose();
    expect(call.state).toBe("ended");
    expect(s.listeners()).toBe(0);
  });

  it("hanging up during the answer prompt does not join", async () => {
    const s = setup();
    const call = await ringing(s);
    const g = gate();
    s.prompt = () => g.wait;
    const accept = call.accept();
    await flush();
    await call.leave();
    g.open();
    await expect(accept).rejects.toMatchObject({ code: "call_ended" });
    expect(s.rpcs).not.toContain("call.join");
    expect(s.live()).toEqual([]);
    expect(s.client.active).toBeNull();
  });

  it("a denied microphone leaves the call ringing, so it can be answered again", async () => {
    const s = setup();
    const call = await ringing(s);
    s.prompt = async () => {
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    };
    await expect(call.accept()).rejects.toThrow();
    expect(call.state).toBe("incoming");
    s.prompt = async () => {};
    await call.accept();
    expect(s.client.active).toBe(call);
  });

  it("a late snapshot does not bring an ended call back", async () => {
    const s = setup();
    const call = await ringing(s);
    s.fire("frame", { t: "call", d: { call: { ...call.info, status: "ended" } } });
    s.fire("frame", { t: "call", d: { call: { ...call.info, status: "active" } } });
    expect(call.status).toBe("ended");
  });

  it("hanging up twice sends one request", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    await Promise.all([call.leave(), call.leave()]);
    expect(s.rpcs.filter((r) => r === "call.leave")).toHaveLength(1);
  });
});

describe("lost network", () => {
  it("gives up when the call does not connect within a minute", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    call.finish();
    vi.useFakeTimers();
    s.callId = "call2";
    const p = s.client.start("c1");
    await vi.advanceTimersByTimeAsync(10);
    const second = await p;
    const errors: string[] = [];
    second.on("error", (e) => errors.push(e.code));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(second.state).toBe("connecting");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.state).toBe("ended");
    expect(errors).toEqual(["timeout"]);
    expect(s.live()).toEqual([]);
  });

  it("a connected call is not given up", async () => {
    vi.useFakeTimers();
    const s = setup();
    const p = s.client.start("c1");
    await vi.advanceTimersByTimeAsync(10);
    const call = await p;
    report(call, "connected");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(call.state).toBe("connected");
  });

  it("the chat socket coming back restarts ICE without showing a reconnect", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    report(call, "connected");
    s.fire("hello");
    s.fire("hello"); // twice: the restart in progress is not repeated
    await flush();
    expect(MediaSocket.all[0]!.sent.filter((t) => t === "restartIce")).toHaveLength(2); // send and receive
    expect(call.state).toBe("connected");
  });

  it("a lost media socket rebuilds the session with the same microphone", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    report(call, "connected");
    MediaSocket.all[0]!.close(1006);
    await until(() => MediaSocket.all[1]?.sent.includes("produce"));
    expect(call.state).toBe("reconnecting");
    report(call, "connected");
    expect(call.state).toBe("connected");
    expect(s.tracks).toHaveLength(1);
    expect(s.live()).toHaveLength(1);
  });
});

describe("the others in the call", () => {
  const notify = (t: string, i = 0) => MediaSocket.all[i]!.onmessage?.({ data: JSON.stringify({ t, d: { userId: "you" } }) });
  const connected = async (leaveWhenAlone?: number) => {
    vi.useFakeTimers();
    const s = setup();
    (s.client.options as { leaveWhenAlone?: number }).leaveWhenAlone = leaveWhenAlone;
    const p = s.client.start("c1");
    await vi.advanceTimersByTimeAsync(10);
    const call = await p;
    report(call, "connected");
    return call;
  };

  it("presence: nobody yet, together, then alone", async () => {
    const call = await connected();
    const seen: string[] = [];
    call.on("participants", () => seen.push(call.presence));
    expect(call.presence).toBe("waiting");
    notify("peerJoined");
    notify("peerLeft");
    await flush();
    expect(seen).toEqual(["together", "alone"]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(call.state).toBe("connected"); // without the option it stays
  });

  it("leaveWhenAlone hangs up only after the others were there and stayed away", async () => {
    const call = await connected(40_000);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(call.state).toBe("connected"); // still waiting for the first one
    notify("peerJoined");
    notify("peerLeft");
    await vi.advanceTimersByTimeAsync(39_000);
    notify("peerJoined");
    await vi.advanceTimersByTimeAsync(100_000);
    expect(call.state).toBe("connected");
    notify("peerLeft");
    await vi.advanceTimersByTimeAsync(39_000);
    expect(call.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(call.state).toBe("ended");
  });

  it("does not count while this device reconnects, and sees who left meanwhile", async () => {
    MediaSocket.peers = ["you"];
    const call = await connected(40_000);
    expect(call.presence).toBe("together");
    MediaSocket.peers = [];
    MediaSocket.all[0]!.close(1006);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(MediaSocket.all.length).toBeGreaterThan(1);
    expect([call.state, call.presence]).toEqual(["reconnecting", "alone"]);
    report(call, "connected");
    await vi.advanceTimersByTimeAsync(39_000);
    expect(call.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(call.state).toBe("ended");
  });
});

describe("lost devices", () => {
  const unplug = (t: FakeMediaStreamTrack) => t.remoteStop();

  it("a microphone that stops by itself is replaced by the default one", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    unplug(s.tracks[0]!);
    await until(() => call.localMedia.audioTrack === (s.tracks[1] as never));
    expect(call.localMedia.micEnabled).toBe(true);
    expect(s.live()).toHaveLength(1);
  });

  it("a muted microphone stays muted after the replacement", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    await call.setMicrophoneEnabled(false);
    unplug(s.tracks[0]!);
    await until(() => call.localMedia.audioTrack === (s.tracks[1] as never));
    expect(call.localMedia.micEnabled).toBe(false);
    expect(s.tracks[1]!.enabled).toBe(false);
  });

  it("without another microphone it shows as off, and turning it on tries again", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    const errors: unknown[] = [];
    call.on("error", (e) => errors.push(e));
    s.prompt = async () => {
      throw Object.assign(new Error("none"), { name: "NotFoundError" });
    };
    unplug(s.tracks[0]!);
    await until(() => errors.length === 1);
    expect(call.localMedia.micEnabled).toBe(false);
    s.prompt = async () => {};
    await call.setMicrophoneEnabled(true);
    expect(call.localMedia.micEnabled).toBe(true);
    expect(s.live()).toHaveLength(1);
  });

  it("two quick taps on the camera button open one camera", async () => {
    const s = setup();
    const call = await s.client.start("c1");
    await Promise.all([call.setCameraEnabled(true), call.setCameraEnabled(true)]);
    expect(s.live().filter((t) => t.kind === "video")).toHaveLength(1);
    await call.setCameraEnabled(false);
    expect(s.live().filter((t) => t.kind === "video")).toHaveLength(0);
  });
});
