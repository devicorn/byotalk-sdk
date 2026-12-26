// byotalk/ai against a running byotalk-server (api + gateway + media). The model, the recognizer and the voice are
// stubs; everything between them is real: messages, claims, the call, Opus and the audio bridge.
import { createHmac } from "node:crypto";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AgentError, type AgentOptions, ByotalkAgent, createByotalkAgent, type EndedCall, type LLMRequest } from "../../src/ai/index.js";
import { loadOpus } from "../../src/ai/opus.js";
import { Signaling } from "../../src/calls/signaling.js";
import type { CallInfo, MediaGrant } from "../../src/calls/types.js";
import { Chat, type Message } from "../../src/core/index.js";
import { ConversationSession } from "../../src/react/session.js";
import { ChatServer } from "../../src/server/index.js";
import { createProject } from "./setup.js";

const API = process.env.BYOTALK_API_URL ?? "http://localhost:3000";
const RT = process.env.BYOTALK_RT_URL ?? "ws://localhost:3001";
const WHSEC = "whsec_" + Buffer.from("integration-test-secret").toString("base64");

let env: string;
let server: ChatServer;
const chats: Chat[] = [];
const agents: ByotalkAgent[] = [];
let n = 0;

const until = async <T>(fn: () => T | undefined | false | null | Promise<T | undefined | false | null>, ms = 10_000, what = fn.toString().slice(0, 120)): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timeout waiting for ${what}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function agent(o: Partial<AgentOptions> & Pick<AgentOptions, "llm">) {
  const userId = o.userId ?? `ai_${++n}`;
  const errors: AgentError[] = [];
  const a = createByotalkAgent({ server, name: "Mia", realtimeUrl: RT, chat: { collectMs: 150 }, ...o, userId });
  a.on("error", (e) => errors.push(e));
  agents.push(a);
  return { a, userId, errors };
}
async function person(user = `user_${++n}`) {
  const chat = new Chat({ env, token: Chat.devToken(user), baseUrl: API, realtimeUrl: RT });
  chats.push(chat);
  await chat.connect();
  return { chat, user };
}
const direct = async (a: string, b: string) => (await server.conversations.create({ type: "direct", members: [a, b] })).id as string;
const said = async (cid: string, by: string) => (await server.messages.list(cid)).data.filter((m: { senderId: string }) => m.senderId === by).map((m: { text: string }) => m.text).reverse() as string[];
/** The metadata of every message the agent sent, oldest first. */
const data = async (cid: string, by: string) =>
  (await server.messages.list(cid)).data.filter((m: { senderId: string }) => m.senderId === by).map((m: { metadata: unknown }) => m.metadata).reverse() as Record<string, unknown>[];
const last = (r: LLMRequest) => String(r.messages.at(-1)!.content);

beforeAll(async () => {
  const p = await createProject(API, "SDK AI tests");
  env = p.env;
  server = new ChatServer({ secretKey: p.secretKey, baseUrl: API, webhookSecret: WHSEC });
});
afterAll(async () => {
  await Promise.all(agents.map((a) => a.stop({ graceMs: 0 })));
  for (const c of chats) await c.disconnect();
});

describe("chat", () => {
  it("answers a message, with instructions, context and portal rules in the right order", async () => {
    const requests: LLMRequest[] = [];
    const { a, userId, errors } = await agent({
      instructions: "You sell bikes.",
      context: ({ user }) => `${user.id} is on the gold plan.`,
      llm: (r) => (requests.push(r), `You said: ${last(r)}`),
    });
    await a.start();
    await server.request("PUT", `/v1/ai/agents/${userId}`, { rules: "Never give discounts." });
    await wait(5_100); // settings are cached for five seconds
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    const typing: string[][] = [];
    conv.on("typing", (ids: string[]) => typing.push(ids));
    await conv.send({ text: "Hello there" });
    await until(async () => (await said(cid, userId)).length);
    expect(await said(cid, userId)).toEqual(["You said: Hello there"]);
    expect(typing.flat()).toContain(userId);
    const { system } = requests[0]!;
    expect(system).toContain("You sell bikes.");
    expect(system).toContain(`${user} is on the gold plan.`);
    expect(system.lastIndexOf("Never give discounts.")).toBeGreaterThan(system.indexOf("gold plan"));
    expect(errors).toEqual([]);
    const portal = await server.request<{ online: boolean; runtime: { chat: boolean; calls: boolean } }>("GET", `/v1/ai/agents/${userId}`);
    expect(portal).toMatchObject({ online: true, runtime: { chat: true, calls: false } });
  });

  it("answers several quick messages once, and once only with two processes", async () => {
    const llm = (r: LLMRequest) => `Got ${last(r)}`;
    const one = await agent({ llm });
    const two = await agent({ llm, userId: one.userId });
    await Promise.all([one.a.start(), two.a.start()]);
    const { chat, user } = await person();
    const cid = await direct(user, one.userId);
    const conv = await chat.conversations.get(cid);
    await conv.send({ text: "one" });
    await conv.send({ text: "two" });
    await conv.send({ text: "three" });
    await until(async () => (await said(cid, one.userId)).length);
    await wait(1_000);
    const answers = await said(cid, one.userId);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain("three");
    expect([...one.errors, ...two.errors]).toEqual([]);
  });

  it("works with a LangChain model, and stays silent while a person has taken over", async () => {
    const { a, userId, errors } = await agent({ llm: new FakeListChatModel({ responses: ["From LangChain"] }) });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    await conv.send({ text: "hi" });
    await until(async () => (await said(cid, userId)).length === 1);
    await a.pause(cid);
    await conv.send({ text: "a person, please" });
    await wait(1_500);
    expect(await said(cid, userId)).toEqual(["From LangChain"]);
    await a.resume(cid);
    await conv.send({ text: "back to you" });
    await until(async () => (await said(cid, userId)).length === 2);
    expect(errors).toEqual([]);
  });

  it("answers in a group only when it is mentioned", async () => {
    const { a, userId } = await agent({ llm: (r) => `Re: ${last(r)}` });
    await a.start();
    const { chat, user } = await person();
    const other = (await person()).user;
    const cid = (await server.conversations.create({ type: "group", name: "Team", members: [user, other, userId] })).id as string;
    const conv = await chat.conversations.get(cid);
    await conv.send({ text: "just talking" });
    await wait(1_000);
    expect(await said(cid, userId)).toEqual([]);
    await conv.send({ text: "what do you think, @Mia?" });
    await until(async () => (await said(cid, userId)).length === 1);
  });

  it("answers each person in a group as that person", async () => {
    const seen: { user: string; last: string; all: string }[] = [];
    const { a, userId, errors } = await agent({
      llm: async (r) => {
        seen.push({ user: r.user.id, last: last(r), all: r.messages.map((m) => m.content).join("|") });
        await wait(700);
        return `For ${r.user.id}`;
      },
    });
    await a.start();
    const [ana, tom] = [await person(), await person()];
    const cid = (await server.conversations.create({ type: "group", name: "Team", members: [ana.user, tom.user, userId] })).id as string;
    const [byAna, byTom] = [await ana.chat.conversations.get(cid), await tom.chat.conversations.get(cid)];
    await byAna.send({ text: "@Mia refund my order" });
    await byTom.send({ text: "@Mia what is my balance?" });
    await until(async () => (await said(cid, userId)).length === 2);
    expect(await said(cid, userId)).toEqual([`For ${ana.user}`, `For ${tom.user}`]);
    expect(seen.map((s) => s.user)).toEqual([ana.user, tom.user]);
    expect(seen[0]!.last).toContain("refund my order");
    expect(seen[0]!.all).not.toContain("balance");
    expect(seen[1]!.last).toContain("what is my balance?");

    // Somebody else talks while the agent works for Ana: the answer stays Ana's, and the remark needs no answer.
    await byAna.send({ text: "@Mia and my address?" });
    await until(() => seen.length === 3);
    await byTom.send({ text: "yes, do it" });
    await until(async () => (await said(cid, userId)).length === 3);
    await wait(1_500);
    expect(seen.map((s) => s.user)).toEqual([ana.user, tom.user, ana.user]);
    expect(errors).toEqual([]);
  });

  it("answers messages that arrived while it was offline", async () => {
    const { a, userId } = await agent({ llm: (r) => `Late: ${last(r)}` });
    await server.users.upsert({ id: userId, name: "Mia" });
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    await (await chat.conversations.get(cid)).send({ text: "anyone?" });
    await wait(300);
    await a.start();
    await until(async () => (await said(cid, userId))[0] === "Late: anyone?");
  });

  it("answers from a webhook without a connection, once per message", async () => {
    const { a, userId, errors } = await agent({ llm: (r) => `Hook: ${last(r)}` });
    await server.users.upsert({ id: userId, name: "Mia" });
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const sent: Message = await (await chat.conversations.get(cid)).send({ text: "ping" });
    const message = await until(async () => (await server.messages.list(cid)).data.find((m: { text: string }) => m.text === "ping"));
    const body = JSON.stringify({ id: "evt_1", type: "message.created", env, createdAt: new Date().toISOString(), data: { conversationId: cid, seq: message.seq, message } });
    const id = "msg_1";
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = "v1," + createHmac("sha256", Buffer.from(WHSEC.slice(6), "base64")).update(`${id}.${ts}.${body}`).digest("base64");
    const headers = { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": signature };
    await Promise.all([a.handleWebhook(body, headers), a.handleWebhook(body, headers)]);
    expect(await said(cid, userId)).toEqual(["Hook: ping"]);
    await expect(a.handleWebhook(body.replace("ping", "pong"), headers)).rejects.toThrow();
    expect(sent.text).toBe("ping");
    expect(errors).toEqual([]);
  });

  it("answers everybody in a group from one webhook", async () => {
    const { a, userId, errors } = await agent({ llm: (r) => `For ${r.user.id}` });
    await server.users.upsert({ id: userId, name: "Mia" });
    const [ana, tom] = [await person(), await person()];
    const cid = (await server.conversations.create({ type: "group", name: "Team", members: [ana.user, tom.user, userId] })).id as string;
    await (await ana.chat.conversations.get(cid)).send({ text: "@Mia one" });
    await (await tom.chat.conversations.get(cid)).send({ text: "@Mia two" });
    const message = await until(async () => (await server.messages.list(cid)).data.find((m: { text: string }) => m.text === "@Mia two"));
    const body = JSON.stringify({ id: "evt_2", type: "message.created", env, createdAt: new Date().toISOString(), data: { conversationId: cid, seq: message.seq, message } });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = "v1," + createHmac("sha256", Buffer.from(WHSEC.slice(6), "base64")).update(`msg_2.${ts}.${body}`).digest("base64");
    await a.handleWebhook(body, { "webhook-id": "msg_2", "webhook-timestamp": ts, "webhook-signature": signature });
    expect(await said(cid, userId)).toEqual([`For ${ana.user}`, `For ${tom.user}`]);
    expect(errors).toEqual([]);
  });

  it("starts over when the user adds something while it is thinking", async () => {
    let aborted = 0;
    const { a, userId, errors } = await agent({
      llm: async (r) => {
        if (last(r) === "book a table") await new Promise<void>((done) => r.signal.addEventListener("abort", () => (aborted++, done())));
        return `Got ${r.messages.filter((m) => m.role === "user").map((m) => m.content).join(" + ")}`;
      },
    });
    await a.start();
    const { chat, user } = await person();
    const conv = await chat.conversations.direct(userId);
    expect(user).toBeTruthy();
    await conv.send({ text: "book a table" });
    await wait(1_000);
    await conv.send({ text: "for four people" });
    await until(async () => (await said(conv.id, userId)).length);
    await wait(500);
    expect(await said(conv.id, userId)).toEqual(["Got book a table\nfor four people"]);
    expect(aborted).toBe(1);
    expect(errors).toEqual([]);
  });

  it("says so when the provider fails, reports it, and recovers", async () => {
    let broken = true;
    const { a, userId, errors } = await agent({
      settings: { fallback: "One moment, please." },
      llm: () => {
        if (broken) throw new Error("quota exceeded");
        return "Back again";
      },
    });
    await a.start();
    const conv = await (await person()).chat.conversations.direct(userId);
    await conv.send({ text: "hi" });
    await until(async () => (await said(conv.id, userId)).length);
    broken = false;
    await conv.send({ text: "still there?" });
    await until(async () => (await said(conv.id, userId)).length === 2);
    expect(await said(conv.id, userId)).toEqual(["One moment, please.", "Back again"]);
    expect(errors.map((e) => e.code)).toContain("llm_failed");
  });

  it("explains a wrong setup", async () => {
    await expect((await agent({ llm: () => "x", realtimeUrl: "ws://127.0.0.1:1" })).a.stop({ graceMs: 0 })).resolves.toBeUndefined();
    expect(() => createByotalkAgent({ server, userId: "x", llm: () => "x" })).toThrow(/realtimeUrl/);
    expect(() => createByotalkAgent({ server, userId: "x", realtimeUrl: RT, llm: () => "x", stt: () => "x" })).toThrow(/both `stt` and `tts`/);
  });
});

// ---------------------------------------------------------------- calls

const RATE = 48_000;
/** Something like a voice: a buzz with a syllable rhythm. */
const buzz = (ms: number, rate: number, hz: number) =>
  Int16Array.from({ length: (rate * ms) / 1000 }, (_, i) => {
    const t = i / rate;
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * hz * h * t) / h;
    return v * 5_000 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 4 * t));
  });

/** A person on the phone who uses the audio bridge in place of a browser. */
async function phone(user: string, cid: string, join?: CallInfo) {
  const { chat } = await person(user);
  const call = join ?? (await chat.rest.request<{ call: CallInfo }>("POST", "/v1/calls", { body: { conversationId: cid, kind: "audio" } })).call;
  const { media } = await chat.rest.request<{ media: MediaGrant }>("POST", `/v1/calls/${call.id}/join`);
  const opus = await loadOpus();
  const encoder = opus.encoder();
  const decoder = opus.decoder();
  const heard: { at: number; loud: boolean }[] = [];
  let closed = false;
  const s = new Signaling(
    globalThis.WebSocket as never,
    () => {},
    () => (closed = true),
    (b) => {
      const pcm = decoder.decode(b.subarray(6));
      heard.push({ at: Date.now(), loud: Math.sqrt(pcm.reduce((x, v) => x + v * v, 0) / pcm.length) > 200 });
    },
  );
  await s.open(media.url);
  await s.request("join", { token: media.token });
  await s.request("audioBridge");
  const queue: Int16Array[] = [];
  const mic = setInterval(() => {
    const p = encoder.encode(queue.shift() ?? new Int16Array(960));
    const packet = new Uint8Array(p.length + 2);
    packet.set([1, 40]);
    packet.set(p, 2);
    s.sendBinary(packet);
  }, 20);
  return {
    call,
    speak(ms: number) {
      const pcm = buzz(ms, RATE, 140);
      for (let i = 0; i + 960 <= pcm.length; i += 960) queue.push(pcm.slice(i, i + 960));
    },
    talking: () => heard.some((h) => h.loud && h.at > Date.now() - 250),
    loudSince: (t: number) => heard.filter((h) => h.loud && h.at > t).length * 20,
    closed: () => closed,
    async hangUp() {
      clearInterval(mic);
      s.close();
      await chat.rest.request("POST", `/v1/calls/${call.id}/leave`).catch(() => {});
    },
  };
}
const status = async (id: string) => (await server.request<{ call?: CallInfo } & CallInfo>("GET", `/v1/calls/${id}`)) as CallInfo & { call?: CallInfo };

/** Runs `fn` with the agent's requests to the server going through `change`. */
async function through(change: (path: string, send: () => Promise<unknown>, method: string) => Promise<unknown>, fn: () => Promise<void>) {
  const original = server.request.bind(server) as (...args: unknown[]) => Promise<unknown>;
  (server as { request: unknown }).request = (...args: unknown[]) => change(String(args[1]), () => original(...args), String(args[0]));
  try {
    await fn();
  } finally {
    (server as { request: unknown }).request = original;
  }
}

describe("chat, the app's own data on an answer", () => {
  const ask = async (userId: string, text = "hi") => {
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    await (await chat.conversations.get(cid)).send({ text });
    await until(async () => (await said(cid, userId)).length);
    return { cid, user };
  };

  it("sends what the options and the tools add, and the tool wins", async () => {
    const seen: unknown[] = [];
    const { a, userId, errors } = await agent({
      tools: [
        {
          name: "search",
          description: "Searches the docs",
          execute: (_, ctx) => {
            ctx.setMetadata!({ sources: ["/pricing"], from: "tool" });
            ctx.setMetadata!({ count: 1, ai: false, aiAnswered: 999_999 });
            return "ok";
          },
        },
      ],
      llm: async (r) => (await r.tools[0]!.execute({}, r.toolContext), "It is on the pricing page."),
      chat: { collectMs: 150, metadata: async (answer) => (seen.push(answer), { from: "options", length: answer.text.length }) },
    });
    await a.start();
    const { cid, user } = await ask(userId);
    const [m] = await data(cid, userId);
    expect(m).toEqual({ sources: ["/pricing"], from: "tool", count: 1, length: 26, ai: true, aiAnswered: expect.any(Number) });
    expect(m!.aiAnswered).not.toBe(999_999);
    expect(seen).toEqual([{ channel: "chat", agentId: userId, conversationId: cid, user: expect.objectContaining({ id: user }), text: "It is on the pricing page.", fallback: false }]);
    expect(errors).toEqual([]);
  });

  it("starts every answer without the data of the one before", async () => {
    let first = true;
    const { a, userId } = await agent({ llm: (r) => (first && r.toolContext.setMetadata!({ only: "first" }), (first = false), `Re: ${last(r)}`), chat: { collectMs: 150, metadata: { brand: "acme" } } });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    await conv.send({ text: "one" });
    await until(async () => (await said(cid, userId)).length === 1);
    await conv.send({ text: "two" });
    await until(async () => (await said(cid, userId)).length === 2);
    const [one, two] = await data(cid, userId);
    expect(one).toMatchObject({ brand: "acme", only: "first" });
    expect(two).toMatchObject({ brand: "acme" });
    expect(two).not.toHaveProperty("only");
  });

  it("puts it on every part of a long answer", async () => {
    const { a, userId } = await agent({ llm: () => Array.from({ length: 1_500 }, (_, i) => `word${i}`).join(" "), chat: { collectMs: 150, metadata: { brand: "acme" } } });
    await a.start();
    const { cid } = await ask(userId);
    await until(async () => (await said(cid, userId)).length > 1);
    await wait(500);
    for (const m of await data(cid, userId)) expect(m).toMatchObject({ brand: "acme", ai: true });
  });

  it("tells the function about a failed model", async () => {
    const { a, userId } = await agent({
      llm: () => Promise.reject(new Error("no credit")),
      chat: { collectMs: 150, metadata: ({ fallback }) => ({ fallback }) },
    });
    await a.start();
    const { cid } = await ask(userId);
    expect((await data(cid, userId))[0]).toMatchObject({ fallback: true });
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["too large", () => ({ big: "é".repeat(2_100) })],
    ["too deep", () => ({ a: { b: { c: { d: { e: {} } } } } })],
    ["not JSON", () => ({ n: 1n })],
    [
      "not there because the function threw",
      () => {
        throw new Error("database is down");
      },
    ],
  ])("still answers when the data is %s", async (_, metadata) => {
    const { a, userId, errors } = await agent({ llm: () => "Hello", chat: { collectMs: 150, metadata } });
    await a.start();
    const { cid } = await ask(userId);
    expect(await said(cid, userId)).toEqual(["Hello"]);
    expect(await data(cid, userId)).toEqual([{ ai: true, aiAnswered: expect.any(Number) }]);
    expect(errors).toHaveLength(1);
  });

  it("takes data up to the limits of the API, and text the database would refuse", async () => {
    const own = { a: { b: { c: { d: { e: 1 } } } }, ["k\0"]: "a\0b", cut: "👍".slice(0, 1) };
    const room = 4_096 - Buffer.byteLength(JSON.stringify({ ...own, k: "ab", cut: "\ufffd", ["k\0"]: undefined, pad: "", ai: true, aiAnswered: Number.MAX_SAFE_INTEGER }));
    const { a, userId, errors } = await agent({ llm: () => "Hello", chat: { collectMs: 150, metadata: { ...own, pad: "x".repeat(room) } } });
    await a.start();
    const { cid } = await ask(userId);
    expect((await data(cid, userId))[0]).toMatchObject({ a: { b: { c: { d: { e: 1 } } } }, k: "ab", cut: "\ufffd", pad: "x".repeat(room) });
    expect(errors).toEqual([]);
  });
});

it("knows an agent among more than a page of them", async () => {
  const ids = Array.from({ length: 130 }, (_, i) => `many_${String(i).padStart(3, "0")}`);
  for (const id of ids) await server.request("POST", `/v1/ai/agents/${id}/register`, { chat: true, calls: false });
  let asked = 0;
  const { a, userId } = await agent({ llm: () => (asked++, "Hello") });
  await a.start();
  for (const id of [ids[0]!, ids[129]!]) {
    const cid = await direct(id, userId);
    await server.messages.send(cid, { senderId: id, text: "hi" });
  }
  await wait(2_000);
  expect(asked).toBe(0);
  const { chat, user } = await person();
  await (await chat.conversations.get(await direct(user, userId))).send({ text: "hi" });
  await until(() => asked === 1);
}, 60_000);

describe("chat, when something goes wrong", () => {
  const lookup = (execute: () => unknown, timeoutMs?: number) => [{ name: "lookup", description: "Looks something up", execute, ...(timeoutMs && { timeoutMs }) }];
  /** Answers with the result of the tool. */
  const useTool = async (r: LLMRequest) => `Result: ${JSON.stringify(await r.tools[0]!.execute({}, r.toolContext))}`;

  it("runs a tool once with two processes", async () => {
    let runs = 0;
    const o = { llm: useTool, tools: lookup(async () => (runs++, await wait(1_500), "done")) };
    const one = await agent(o);
    const two = await agent({ ...o, userId: one.userId });
    await Promise.all([one.a.start(), two.a.start()]);
    const { chat, user } = await person();
    const cid = await direct(user, one.userId);
    const conv = await chat.conversations.get(cid);
    await conv.send({ text: "refund me" });
    await until(() => runs === 1);
    await until(async () => (await said(cid, one.userId)).length);
    await wait(1_500);
    expect(runs).toBe(1);
    expect(await said(cid, one.userId)).toHaveLength(1);
  });

  it("hands an unfinished answer to the next process when it is stopped", async () => {
    let started = 0;
    const one = await agent({ llm: async (r) => (started++, await new Promise((done) => r.signal.addEventListener("abort", done)), "never") });
    await one.a.start();
    const { chat, user } = await person();
    const cid = await direct(user, one.userId);
    await (await chat.conversations.get(cid)).send({ text: "where is my order?" });
    await until(() => started);
    await one.a.stop({ graceMs: 100 });
    const two = await agent({ userId: one.userId, llm: (r) => `Second: ${last(r)}` });
    await two.a.start();
    await until(async () => (await said(cid, one.userId)).length, 8_000);
    expect(await said(cid, one.userId)).toEqual(["Second: where is my order?"]);
  });

  it("does not wait forever for a tool", async () => {
    const { a, userId } = await agent({ llm: async (r) => (await useTool(r).catch(() => "")) || "I could not look it up.", tools: lookup(() => new Promise(() => {}), 1_000) });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    await (await chat.conversations.get(cid)).send({ text: "look it up" });
    await until(async () => (await said(cid, userId)).length, 8_000);
    expect(await said(cid, userId)).toHaveLength(1);
  });

  it("says nothing more in a group it was removed from", async () => {
    let started = 0;
    const { a, userId } = await agent({ llm: async () => (started++, await wait(1_500), "too late") });
    await a.start();
    const { chat, user } = await person();
    const cid = (await server.conversations.create({ type: "group", name: "Team", members: [user, userId] })).id as string;
    await (await chat.conversations.get(cid)).send({ text: "@Mia hello" });
    await until(() => started);
    await server.request("DELETE", `/v1/conversations/${cid}/members/${userId}`);
    await wait(3_000);
    expect(await said(cid, userId)).toEqual([]);
  });

  it("does not answer a message that was deleted while it was writing", async () => {
    let started = 0;
    const { a, userId } = await agent({ llm: async () => (started++, await wait(1_500), "about the deleted message") });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    await (await chat.conversations.get(cid)).send({ text: "oops, wrong chat" });
    const m = await until(async () => (await server.messages.list(cid)).data[0]);
    await until(() => started);
    await server.request("DELETE", `/v1/messages/${m.id}`);
    await wait(3_000);
    expect(await said(cid, userId)).toEqual([]);
  });

  it("sends its answer again when the server did not take it", async () => {
    const { a, userId } = await agent({ llm: () => "Here you are" });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    let refused = 0;
    await through(
      (path, send, method) => (method === "POST" && path.endsWith(`/${cid}/messages`) && refused++ === 0 ? Promise.reject(Object.assign(new Error("Unavailable"), { status: 503 })) : send()),
      async () => {
        await conv.send({ text: "hi" });
        await wait(5_000);
      },
    );
    expect(refused).toBeGreaterThan(1);
    expect(await said(cid, userId)).toEqual(["Here you are"]);
  });

  it("sends the rest of a long answer when the server did not take its second part", async () => {
    let asked = 0;
    const long = Array.from({ length: 1_500 }, (_, i) => `word${i}`).join(" ");
    const { a, userId } = await agent({ llm: () => (asked++, long) });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    let sent = 0;
    await through(
      // The first part goes through. The second fails for all six tries of the first attempt, which take 30 seconds.
      (path, send, method) => (method === "POST" && path.endsWith(`/${cid}/messages`) && ++sent > 1 && sent < 8 ? Promise.reject(Object.assign(new Error("Unavailable"), { status: 503 })) : send()),
      async () => {
        await conv.send({ text: "tell me everything" });
        await until(async () => (await said(cid, userId)).length > 1, 55_000);
        await wait(1_000);
      },
    );
    expect(asked).toBe(1);
    const parts = await said(cid, userId);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join(" ").split(/\s+/)).toEqual(long.split(" "));
  }, 70_000);

  it("does not answer what was written while a person had taken over", async () => {
    const { a, userId } = await agent({ llm: (r) => `Re: ${last(r)}` });
    await a.start();
    const { chat, user } = await person();
    const cid = await direct(user, userId);
    const conv = await chat.conversations.get(cid);
    await a.pause(cid);
    await conv.send({ text: "for the person" });
    await wait(500);
    await a.resume(cid);
    await a.stop({ graceMs: 0 });
    const next = await agent({ userId, llm: (r) => `Re: ${last(r)}` });
    await next.a.start(); // catches up
    await wait(2_000);
    expect(await said(cid, userId)).toEqual([]);
    await conv.send({ text: "for the agent" });
    await until(async () => (await said(cid, userId)).length);
    expect((await said(cid, userId)).join()).toContain("for the agent");
  });
});

describe("calls", () => {
  /** Speaks 60 ms per character. */
  const tts = ({ text }: { text: string }) => ({ audio: new Uint8Array(buzz(text.length * 60, 24_000, 220).buffer), sampleRate: 24_000 });

  it("picks up, greets, listens, answers, stops when interrupted, and hangs up", async () => {
    const words = ["What are your opening hours", "Stop, one more thing", "Goodbye"];
    const requests: LLMRequest[] = [];
    const spoken: string[] = [];
    const { a, userId, errors } = await agent({
      settings: { greeting: "Hello, this is Mia." },
      stt: () => words[Math.min(spoken.length++, words.length - 1)]!,
      tts,
      tools: [],
      llm: (r) => {
        requests.push(r);
        if (requests.length === 1) return "We are open from nine to five on every day of the week, and on Saturday we are open until noon. On Sunday we are closed all day long.";
        return "Sure, go ahead.";
      },
    });
    const ended: EndedCall[] = [];
    a.on("call_ended", (c) => ended.push(c));
    await a.start();
    const { user } = await person();
    const cid = await direct(user, userId);
    const p = await phone(user, cid);
    try {
      await until(p.talking, 8_000, "the greeting");
      await until(() => !p.talking(), 8_000, "the end of the greeting");
      p.speak(1_200);
      const asked = Date.now();
      await until(p.talking, 8_000, "the answer");
      console.info(`answer began ${Date.now() - asked - 1_200} ms after the question ended`);
      expect(requests[0]!.channel).toBe("voice");
      expect(requests[0]!.messages.at(-1)!.content).toContain("opening hours");
      await wait(1_000);
      p.speak(1_500);
      await until(() => !p.talking(), 2_000, "silence after the interruption");
      await until(() => requests.length === 2 && p.talking(), 8_000, "the second answer");
      // The model is told only what the caller heard.
      const cut = requests[1]!.messages.filter((m) => m.role === "assistant").at(-1)!.content;
      expect(cut).not.toContain("closed all day long");
      expect((await status(p.call.id)).status ?? (await status(p.call.id)).call?.status).toBe("active");
    } finally {
      await p.hangUp();
    }
    await until(() => ended.length, 8_000, "call_ended");
    expect(ended[0]).toMatchObject({ callId: p.call.id, conversationId: cid, user: { id: user } });
    expect(ended[0]!.transcript.map((t) => t.text).join(" ")).toContain("opening hours");
    expect(errors).toEqual([]);
  });

  it("is answered by one of two processes, and ended when the agent stops", async () => {
    const o = { llm: () => "Hi", stt: () => "hello", tts, settings: { greeting: "Hello, this is Mia." } };
    const one = await agent(o);
    const two = await agent({ ...o, userId: one.userId });
    let started = 0;
    for (const x of [one, two]) x.a.on("call_started", () => started++);
    await Promise.all([one.a.start(), two.a.start()]);
    const { user } = await person();
    const p = await phone(user, await direct(user, one.userId));
    await until(p.talking, 8_000, "the greeting");
    expect(started).toBe(1);
    await Promise.all([one.a.stop({ graceMs: 200 }), two.a.stop({ graceMs: 200 })]);
    await until(p.closed, 8_000, "the end of the call");
    await p.hangUp();
    expect([...one.errors, ...two.errors]).toEqual([]);
  });

  const voice = { llm: () => "Hi", stt: () => "hello", tts, settings: { greeting: "Hello, this is Mia, how can I help you?" } };
  const state = async (id: string) => {
    const r = await status(id);
    return (r.call ?? r).status;
  };

  it("talks to several callers at once, up to maxConcurrent; the next one waits for a free place", async () => {
    const { a, userId, errors } = await agent({ ...voice, calls: { maxConcurrent: 2 } });
    let open = 0;
    let most = 0;
    a.on("call_started", () => (most = Math.max(most, ++open)));
    a.on("call_ended", () => open--);
    await a.start();
    const people = await Promise.all([1, 2, 3].map(() => person()));
    const phones = await Promise.all(people.map(async ({ user }) => phone(user, await direct(user, userId))));
    try {
      await until(() => open === 2, 8_000, "two calls");
      await wait(2_500);
      const states = await Promise.all(phones.map((p) => state(p.call.id)));
      expect([...states].sort()).toEqual(["active", "active", "ringing"]);
      await phones[states.indexOf("active")]!.hangUp();
      await until(async () => (await state(phones[states.indexOf("ringing")]!.call.id)) === "active", 10_000, "the third call");
      expect(most).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await Promise.all(phones.map((p) => p.hangUp()));
    }
  });

  it("leaves a group call when every person has left", async () => {
    const { a, userId } = await agent({ ...voice, calls: { groups: true } });
    let ended = 0;
    a.on("call_ended", () => ended++);
    await a.start();
    const one = (await person()).user;
    const two = (await person()).user;
    const cid = (await server.conversations.create({ type: "group", name: "Team", members: [one, two, userId] })).id as string;
    const p1 = await phone(one, cid);
    const p2 = await phone(two, cid, p1.call);
    await until(async () => (await status(p1.call.id).then((r) => r.call ?? r)).participants.every((x) => x.state === "joined"), 8_000, "three people in the call");
    await p1.hangUp();
    await wait(6_000);
    expect(ended).toBe(0); // one person is still there
    await p2.hangUp();
    await until(async () => (await state(p1.call.id)) === "ended", 10_000, "the end of the call");
    await until(() => ended === 1);
  });

  it("leaves a call to the next process when it is stopped while answering", async () => {
    const one = await agent(voice);
    await one.a.start();
    const { user } = await person();
    const cid = await direct(user, one.userId);
    let p!: Awaited<ReturnType<typeof phone>>;
    let claiming = false;
    await through(
      async (path, send) => {
        if (path.endsWith("/claim")) {
          claiming = true;
          await wait(800);
        }
        return send();
      },
      async () => {
        p = await phone(user, cid);
        await until(() => claiming, 5_000, "the claim");
        await one.a.stop({ graceMs: 200 });
      },
    );
    try {
      const two = await agent({ ...voice, userId: one.userId });
      await two.a.start();
      await until(p.talking, 25_000, "the greeting of the second process");
      expect(await state(p.call.id)).toBe("active");
    } finally {
      await p.hangUp();
    }
  }, 45_000);

  it("tries again when the server is too busy to answer a call", async () => {
    const { a, userId } = await agent(voice);
    await a.start();
    const { user } = await person();
    const cid = await direct(user, userId);
    let refused = 0;
    await through(
      (path, send) => (path.endsWith("/claim") && refused++ < 2 ? Promise.reject(Object.assign(new Error("Too many requests"), { status: 429, code: "rate_limited" })) : send()),
      async () => {
        const p = await phone(user, cid);
        await until(p.talking, 10_000, "the greeting");
        await p.hangUp();
      },
    );
    expect(refused).toBeGreaterThan(2);
  });

  it("declines calls when it has no voice", async () => {
    const { a, userId } = await agent({ llm: () => "x" });
    await a.start();
    const { user, chat } = await person();
    const { call } = await chat.rest.request<{ call: CallInfo }>("POST", "/v1/calls", { body: { conversationId: await direct(user, userId), kind: "audio" } });
    const c = await until(async () => {
      const r = await status(call.id);
      const info = r.call ?? r;
      return info.status === "ended" && info;
    });
    expect(c.endReason).toBe("declined");
  });

  it("takes the call settings from the portal: a fresh start, the transcript in the chat, and an end from the server", async () => {
    const requests: LLMRequest[] = [];
    const { a, userId, errors } = await agent({
      ...voice,
      llm: (r) => {
        requests.push(r);
        return r.channel === "voice" ? "We open at nine." : "Noted, thank you.";
      },
      stt: () => "When do you open",
      calls: { history: 20 },
    });
    const ended: EndedCall[] = [];
    a.on("call_ended", (c) => ended.push(c));
    await a.start();
    await server.request("PUT", `/v1/ai/agents/${userId}`, { callHistory: 0, callTranscript: true });
    const { user } = await person();
    const cid = await direct(user, userId);
    await server.messages.send(cid, { senderId: user, text: "My order number is 4711" });
    await until(async () => (await said(cid, userId)).length, 8_000, "the answer in the chat");
    const p = await phone(user, cid);
    try {
      await until(p.talking, 8_000, "the greeting");
      await until(() => !p.talking(), 8_000, "the end of the greeting");
      p.speak(1_200);
      await until(() => requests.some((r) => r.channel === "voice") && p.talking(), 8_000, "the answer in the call");
      const asked = requests.find((r) => r.channel === "voice")!;
      expect(last(asked)).toContain("When do you open");
      expect(JSON.stringify(asked.messages)).not.toContain("4711");
      const live = await server.calls.list({ live: true, conversationId: cid });
      expect(live.data.map((c) => c.id)).toEqual([p.call.id]);
      await until(() => !p.talking(), 8_000, "the end of the answer");
      await server.calls.end(p.call.id);
      await until(p.closed, 8_000, "the end of the call");
    } finally {
      await p.hangUp();
    }
    expect((await server.calls.list({ live: true, conversationId: cid })).data).toEqual([]);
    await until(() => ended.length, 8_000, "call_ended");
    await until(async () => (await said(cid, userId)).includes("We open at nine."), 8_000, "the transcript");
    expect(await said(cid, user)).toContain("When do you open");
    // The written lines are not questions: the model is not asked about them again.
    await wait(1_500);
    expect(requests.filter((r) => r.channel !== "voice")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("ends a call for everybody at the longest time that the portal allows", async () => {
    const { a, userId, errors } = await agent({ ...voice, calls: { endForAll: true, maxMinutes: 30, silence: { hangUpAfterMs: false } } });
    await a.start();
    await server.request("PUT", `/v1/ai/agents/${userId}`, { maxCallMinutes: 1 });
    const { user } = await person();
    const p = await phone(user, await direct(user, userId));
    const began = Date.now();
    try {
      await until(p.talking, 8_000, "the greeting");
      await until(async () => (await state(p.call.id)) === "ended", 90_000, "the end of the call");
      expect(Date.now() - began).toBeGreaterThan(50_000);
    } finally {
      await p.hangUp();
    }
    expect(errors).toEqual([]);
  }, 110_000);
});

describe("byotalk/react", () => {
  it("shows a conversation, sends into it, and brings it back without a connection", async () => {
    const store = new Map<string, string>();
    const persistence = {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
    };
    const { user } = await person();
    const { user: other } = await person();
    const cid = await direct(user, other);
    await server.messages.send(cid, { senderId: other, text: "Are you there?" });
    const chat = new Chat({ env, token: Chat.devToken(user), userId: user, baseUrl: API, realtimeUrl: RT, persistence });
    chats.push(chat);
    await chat.connect();
    const s = new ConversationSession(chat, cid, 50);
    const off = s.subscribe(() => {});
    const texts = () => s.get().messages.map((m) => m.text);
    await until(() => texts().includes("Are you there?"), 8_000, "the first message");
    await s.send({ text: "Yes, I am here" });
    await until(async () => (await said(cid, user)).length === 1, 8_000, "the message on the server");
    await server.messages.send(cid, { senderId: other, text: "Good" });
    await until(() => texts().length === 3, 8_000, "the live message");
    expect(texts()).toEqual(["Are you there?", "Yes, I am here", "Good"]);
    await wait(1_000);
    off();
    await chat.disconnect();

    const offline = new Chat({ env, token: Chat.devToken(user), userId: user, baseUrl: "http://localhost:9", realtimeUrl: "ws://localhost:9", persistence, logLevel: "silent" });
    chats.push(offline);
    offline.connect().catch(() => {});
    const saved = new ConversationSession(offline, cid, 50);
    const stop = saved.subscribe(() => {});
    await until(() => saved.get().messages.length === 3, 8_000, "the saved messages");
    expect(saved.get().saved).toBe(true);
    stop();
  });
});
