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
async function phone(user: string, cid: string) {
  const { chat } = await person(user);
  const { call } = await chat.rest.request<{ call: CallInfo }>("POST", "/v1/calls", { body: { conversationId: cid, kind: "audio" } });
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
});
