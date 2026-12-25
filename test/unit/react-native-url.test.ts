// React Native CLI apps have React Native's own URL classes. Before 0.80 most of their members throw.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthManager } from "../../src/core/auth.js";
import { RestClient } from "../../src/core/rest.js";
import { Signaling, isSafeMediaUrl } from "../../src/calls/signaling.js";

class Missing {
  constructor() {
    throw new Error("not implemented");
  }
}

beforeEach(() => {
  vi.stubGlobal("URL", Missing);
  vi.stubGlobal("URLSearchParams", Missing);
});
afterEach(() => vi.unstubAllGlobals());

it("sends REST requests without the URL classes", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => "{}" };
  }) as unknown as typeof fetch;
  const rest = new RestClient("https://api.example.com/", "env_1", { get: async () => "t", canRefresh: false } as unknown as AuthManager, fetchImpl);
  await rest.request("GET", "/v1/messages", { query: { q: "a&b=c d+é", limit: 5, before: undefined, unread: false } });
  expect(urls).toEqual(["https://api.example.com/v1/messages?env=env_1&q=a%26b%3Dc%20d%2B%C3%A9&limit=5&unread=false"]);
});

it("opens a call connection without the URL classes", async () => {
  const opened: string[] = [];
  class WS {
    onopen: (() => void) | null = null;
    constructor(url: string) {
      opened.push(url);
      queueMicrotask(() => this.onopen?.());
    }
    close() {}
  }
  const s = new Signaling(WS as never, () => {}, () => {});
  await s.open("wss://media.example.com/");
  expect(opened).toEqual(["wss://media.example.com/v1/call"]);
  await expect(s.open("ws://media.example.com/?x=1")).rejects.toMatchObject({ code: "invalid_request", message: "Refusing insecure media server URL ws://media.example.com/" });
  expect(opened).toHaveLength(1);
  s.close();
});

it.each(["wss://media.example.com", "WSS://media.example.com:8443/x", "ws://localhost", "ws://localhost:3303", "ws://127.0.0.1:3303/", "ws://[::1]:3303"])("accepts %s", (u) => {
  expect(isSafeMediaUrl(u)).toBe(true);
});

it.each([
  "ws://media.example.com",
  "ws://localhost.evil.com",
  "ws://localhost@evil.com",
  "ws://localhost:3303@evil.com",
  "ws://127.0.0.1.evil.com",
  "ws://127.0.0.10",
  "ws://evil.com/#ws://localhost",
  "ws://localhost\\@evil.com",
  "ws://[::1].evil.com",
  " ws://evil.com",
  "http://localhost",
  "https://media.example.com",
  "wss://",
  "",
])("refuses %j", (u) => {
  expect(isSafeMediaUrl(u)).toBe(false);
});
