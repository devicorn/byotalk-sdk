// A token the server refused must never be sent again, and short tokens must not cause a refresh loop.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../src/core/auth.js";
import { Chat } from "../../src/core/chat.js";
import type { ChatError } from "../../src/core/errors.js";
import { RestClient } from "../../src/core/rest.js";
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

describe("a refused token", () => {
  const authed = (i: number) => {
    FakeWS.instances[i]!.readyState = 1;
    FakeWS.instances[i]!.onopen?.({});
    return JSON.parse(FakeWS.instances[i]!.sent[0]!).d.token as string;
  };
  const refuse = async (i: number) => {
    FakeWS.instances[i]!.onclose?.({ code: 4001, reason: "" });
    await flush();
  };

  it("is never sent again when the provider fails for a while after a 4001", async () => {
    const provider = vi.fn().mockResolvedValueOnce("old").mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503")).mockResolvedValue("new");
    const t = newTransport(provider);
    const errors: ChatError[] = [];
    t.on("error", (e: ChatError) => errors.push(e));
    t.start();
    await flush();
    expect(authed(0)).toBe("old");
    await refuse(0);
    expect(t.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider).toHaveBeenCalledTimes(4);
    expect(authed(FakeWS.instances.length - 1)).toBe("new");
    expect(t.state).toBe("reconnecting");
    expect(errors.map((e) => e.code)).toEqual(["token_provider", "token_provider"]);
    t.stop();
  });

  it("ends with a clear error when the provider returns it again", async () => {
    const t = newTransport(() => Promise.resolve("cached"));
    const errors: ChatError[] = [];
    t.on("error", (e: ChatError) => errors.push(e));
    t.start();
    await flush();
    await refuse(0);
    expect(t.state).toBe("failed");
    expect(errors[0]).toMatchObject({ code: "token_invalid", type: "authentication" });
    expect(errors[0]!.message).toContain("do not cache");
    expect(FakeWS.instances).toHaveLength(1);
  });

  it("is the refreshed token once the socket has switched to it", async () => {
    let n = 0;
    const t = newTransport(() => Promise.resolve(`tok${++n}`));
    t.on("error", () => {});
    t.start();
    await flush();
    const ws = FakeWS.instances[0]!;
    expect(authed(0)).toBe("tok1");
    ws.onmessage?.({ data: JSON.stringify({ t: "hello", d: {} }) });
    ws.onmessage?.({ data: JSON.stringify({ t: "token_expiring", d: {} }) });
    await flush();
    const frame = JSON.parse(ws.sent.at(-1)!);
    expect(frame).toMatchObject({ t: "token.refresh", d: { token: "tok2" } });
    ws.onmessage?.({ data: JSON.stringify({ t: "ack", re: frame.id, d: {} }) });
    await flush();
    await refuse(0); // tok2 ran out as well
    await vi.advanceTimersByTimeAsync(1);
    expect(authed(1)).toBe("tok3");
    t.stop();
  });

  it("does not refresh in a loop when short tokens bring a warning after every refresh", async () => {
    let n = 0;
    const provider = vi.fn(() => Promise.resolve(`tok${++n}`));
    const t = newTransport(provider);
    t.on("error", () => {});
    t.start();
    await flush();
    const ws = FakeWS.instances[0]!;
    authed(0);
    ws.onmessage?.({ data: JSON.stringify({ t: "hello", d: {} }) });
    for (let i = 0; i < 10; i++) {
      ws.onmessage?.({ data: JSON.stringify({ t: "token_expiring", d: {} }) });
      await flush();
      ws.onmessage?.({ data: JSON.stringify({ t: "ack", re: JSON.parse(ws.sent.at(-1)!).id, d: {} }) });
      await flush();
    }
    expect(provider).toHaveBeenCalledTimes(2);
    t.stop();
  });

  it("stops after a new token is refused too", async () => {
    let n = 0;
    const t = newTransport(() => Promise.resolve(`tok${++n}`));
    t.on("error", () => {});
    t.start();
    await flush();
    await refuse(0);
    await vi.advanceTimersByTimeAsync(1);
    await refuse(1);
    expect(t.state).toBe("failed");
    expect(n).toBe(2);
  });

  it("is replaced once for REST requests that were sent together", async () => {
    let n = 0;
    const provider = vi.fn(() => Promise.resolve(`tok${++n}`));
    const waiting: (() => void)[] = [];
    const fetchImpl = vi.fn((_url: string, init: { headers: Record<string, string> }) => {
      const auth = init.headers.authorization;
      const res = auth === "Bearer tok1" ? new Response(JSON.stringify({ error: { code: "token_expired", message: "expired" } }), { status: 401 }) : new Response("{}");
      return new Promise<Response>((r) => waiting.push(() => r(res)));
    });
    const auth = new AuthManager(provider);
    const rest = new RestClient("https://api.test", "env_1", auth, fetchImpl as never);
    const both = Promise.all([rest.request("GET", "/a"), rest.request("GET", "/b")]);
    await vi.advanceTimersByTimeAsync(0);
    waiting[0]!();
    await vi.advanceTimersByTimeAsync(0);
    waiting[1]!(); // late answer: tok2 is already here and must stay
    await vi.advanceTimersByTimeAsync(0);
    waiting.slice(2).forEach((f) => f());
    await both;
    expect(provider).toHaveBeenCalledTimes(2);
  });
});

describe("a device clock that is ahead", () => {
  it("does not call the provider for every request", async () => {
    const exp = Math.floor(Date.now() / 1000) - 3600;
    let n = 0;
    const provider = vi.fn(() => Promise.resolve(`h.${btoa(JSON.stringify({ exp, n: ++n }))}.s`));
    const auth = new AuthManager(provider);
    const first = await auth.get();
    expect(await auth.get()).toBe(first);
    expect(provider).toHaveBeenCalledTimes(1);
    auth.invalidate(first);
    expect(await auth.get()).not.toBe(first);
    expect(provider).toHaveBeenCalledTimes(2);
  });
});

describe("connect()", () => {
  it("rejects with the real reason, not with a generic one", async () => {
    vi.stubGlobal("WebSocket", FakeWS);
    const chat = new Chat({ env: "env_1", token: "h.e30.s", baseUrl: "https://api.test", realtimeUrl: "wss://rt.test" });
    const failed = chat.connect().catch((e: ChatError) => e);
    await flush();
    FakeWS.instances[0]!.onclose?.({ code: 4003, reason: "" });
    expect(await failed).toMatchObject({ code: "forbidden", type: "permission" });
    expect(chat.connectionState).toBe("failed");
  });
});
