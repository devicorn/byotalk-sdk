import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { SimpleChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { StringOutputParser } from "@langchain/core/output_parsers";
import { MemorySaver, MessagesAnnotation, StateGraph } from "@langchain/langgraph";
import { createAgent as createLangChainAgent } from "langchain";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { afterEach, describe, expect, it } from "vitest";
import { alternate, langgraph, resolveLLM } from "../../src/ai/brain.js";
import type { AgentMessage, AgentTool, LLM, LLMRequest, ToolContext } from "../../src/ai/types.js";

const user = { id: "u1", name: "Asha", metadata: {} };
let n = 0;
const say = (content: string, id = `m${++n}`): AgentMessage => ({ id, role: "user", content });
const replied = (content: string, id = `m${++n}`): AgentMessage => ({ id, role: "assistant", content });

function request(over: Partial<LLMRequest> = {}): LLMRequest {
  const signal = over.signal ?? new AbortController().signal;
  const base = { channel: "chat" as const, agentId: "ai", conversationId: "c1", user };
  return { ...base, system: "RULES", messages: [say("hello")], tools: [], signal, toolContext: { ...base, signal, pause: async () => {} } as ToolContext, ...over };
}
async function read(llm: LLM, over: Partial<LLMRequest> = {}): Promise<string> {
  let out = "";
  for await (const t of resolveLLM(llm).stream(request(over))) out += t;
  return out;
}

// ---- a stand-in for any OpenAI-compatible provider

type Body = { messages: Record<string, unknown>[]; tools?: unknown[]; [k: string]: unknown };
const servers: (() => void)[] = [];
afterEach(() => servers.splice(0).forEach((close) => close()));

async function endpoint(turns: (unknown[] | { status: number; body: string })[], done = "data: [DONE]\n\n") {
  const seen: { body: Body; headers: IncomingMessage["headers"]; url: string }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ body: JSON.parse(raw) as Body, headers: req.headers, url: req.url ?? "" });
      const turn = turns[seen.length - 1]!;
      if (!Array.isArray(turn)) return void res.writeHead(turn.status, { "content-type": "application/json" }).end(turn.body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": OPENROUTER PROCESSING\n\n");
      const all = turn.map((t) => `data: ${JSON.stringify(t)}\n\n`).join("") + done;
      // Cut in odd places, through multi-byte characters too.
      const bytes = Buffer.from(all);
      for (let i = 0; i < bytes.length; i += 7) res.write(bytes.subarray(i, i + 7));
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(() => (server.closeAllConnections(), server.close()));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}
const delta = (d: unknown, finish_reason: string | null = null) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: d, finish_reason }] });

const order: AgentTool & { calls: unknown[] } = {
  name: "order_status",
  description: "Looks up an order",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  calls: [],
  execute(args: unknown) {
    this.calls.push(args);
    return { status: "shipped" };
  },
};
const toolTurn = [
  delta({ role: "assistant", content: "Let me look." }),
  delta({ reasoning_details: [{ type: "reasoning.text", index: 0, text: "need " }] }),
  delta({ reasoning_details: [{ type: "reasoning.text", index: 0, text: "order", signature: "sig" }] }),
  delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "order_status", arguments: '{"id":' }, extra_content: { google: { thought_signature: "ts" } } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: '"42"}' } }] }),
  delta({}, "tool_calls"),
];
const doneTurn = [delta({ content: "It " }), delta({ content: "shipped ✅ नमस्ते" }), delta({}, "stop"), { id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }];

describe("functions", () => {
  it("accepts text, promises and streams", async () => {
    expect(await read(() => "hi")).toBe("hi");
    expect(await read(async () => "hi")).toBe("hi");
    expect(
      await read(async function* ({ system, messages }) {
        yield system;
        yield messages[0]!.content;
      }),
    ).toBe("RULEShello");
  });
  it("explains what is wrong with other values", () => {
    expect(() => resolveLLM("gpt-5" as never)).toThrow(/model name/);
    expect(() => resolveLLM({} as never)).toThrow(/LangChain chat model/);
    expect(() => resolveLLM({ baseUrl: "http://x" } as never)).toThrow(/model/);
  });
});

describe("OpenAI-compatible endpoints", () => {
  it("runs tools and sends back what the provider needs", async () => {
    const e = await endpoint([toolTurn, doneTurn]);
    order.calls = [];
    expect(await read({ baseUrl: `${e.baseUrl}/`, model: "any/model", apiKey: "k", headers: { "x-title": "t" }, body: { temperature: 0 } }, { tools: [order] })).toBe("Let me look. It shipped ✅ नमस्ते");
    expect(order.calls).toEqual([{ id: "42" }]);
    expect(e.seen[0]!.url).toBe("/v1/chat/completions");
    expect(e.seen[0]!.headers).toMatchObject({ authorization: "Bearer k", "x-title": "t" });
    expect(e.seen[0]!.body).toMatchObject({ model: "any/model", stream: true, temperature: 0, messages: [{ role: "system", content: "RULES" }, { role: "user", content: "hello" }] });
    const [assistant, tool] = e.seen[1]!.body.messages.slice(2);
    expect(assistant).toEqual({
      role: "assistant",
      content: "Let me look.",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "order_status", arguments: '{"id":"42"}' }, extra_content: { google: { thought_signature: "ts" } } }],
      reasoning_details: [{ type: "reasoning.text", index: 0, text: "need order", signature: "sig" }],
    });
    expect(tool).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"status":"shipped"}' });
  });
  it("reports errors without the key", async () => {
    const e = await endpoint([{ status: 401, body: '{"error":"bad key sk-abcdef123456 secret99"}' }, [{ error: { message: "overloaded" } }], [delta({ content: "x" }, "content_filter")]]);
    const llm = { baseUrl: e.baseUrl, model: "m", apiKey: "secret99" };
    const err = await read(llm).catch((x: Error) => x.message);
    expect(err).toContain("answered 401");
    expect(err).not.toMatch(/secret99|abcdef/);
    await expect(read(llm)).rejects.toThrow("overloaded");
    await expect(read(llm)).rejects.toMatchObject({ code: "llm_refused" });
  });
});

describe("Vercel AI SDK", () => {
  it("streams and runs tools", async () => {
    const e = await endpoint([toolTurn, doneTurn]);
    order.calls = [];
    const model = createOpenAICompatible({ name: "any", baseURL: e.baseUrl, apiKey: "k" })("some-model");
    expect(await read(model, { tools: [order] })).toBe("Let me look. It shipped ✅ नमस्ते");
    expect(order.calls).toEqual([{ id: "42" }]);
    expect(e.seen[0]!.body.messages[0]).toEqual({ role: "system", content: "RULES" });
  });
  it("throws provider errors", async () => {
    const e = await endpoint([{ status: 400, body: '{"error":{"message":"no such model"}}' }]);
    await expect(read(createOpenAICompatible({ name: "any", baseURL: e.baseUrl })("nope"))).rejects.toThrow(/no such model|Bad Request/);
  });
});

/** A LangChain chat model that records its input and answers with a function of it. */
class Echo extends SimpleChatModel {
  seen: BaseMessage[][] = [];
  constructor(private readonly answer: (m: BaseMessage[]) => AIMessageChunk[]) {
    super({});
  }
  _llmType() {
    return "echo";
  }
  async _call(m: BaseMessage[]) {
    return this.answer(m).map((c) => c.text).join("");
  }
  override async *_streamResponseChunks(m: BaseMessage[], options: this["ParsedCallOptions"], run?: Parameters<SimpleChatModel["_streamResponseChunks"]>[2]) {
    this.seen.push([...m]);
    for (const message of this.answer(m)) {
      options.signal?.throwIfAborted();
      const chunk = new ChatGenerationChunk({ message, text: message.text });
      yield chunk;
      await run?.handleLLMNewToken(chunk.text, undefined, undefined, undefined, undefined, { chunk });
    }
  }
  override bindTools() {
    return this as never;
  }
}
const chunk = (content: string) => new AIMessageChunk({ content });
const brief = (m: BaseMessage[]) => m.map((x) => `${x.getType()}:${x.text}`);

describe("LangChain", () => {
  it("streams a chat model, a chain and a model with fallbacks", async () => {
    const model = new FakeListChatModel({ responses: ["hello there"] });
    expect(await read(model)).toBe("hello there");
    expect(await read(model.pipe(new StringOutputParser()))).toBe("hello there");
    expect(await read(model.withFallbacks([model]))).toBe("hello there");
  });
  it("reads content blocks and runs tools", async () => {
    order.calls = [];
    const model = new Echo((m) =>
      m.at(-1)!.getType() === "tool"
        ? [new AIMessageChunk({ content: [{ type: "reasoning", reasoning: "hidden" }, { type: "text", text: "It shipped" }] as never })]
        : [chunk("Let me look."), new AIMessageChunk({ content: "", tool_call_chunks: [{ index: 0, id: "c1", name: "order_status", args: '{"id":"42"}', type: "tool_call_chunk" }] })],
    );
    expect(await read(model, { tools: [order] })).toBe("Let me look. It shipped");
    expect(order.calls).toEqual([{ id: "42" }]);
    expect(brief(model.seen[1]!)).toEqual(["system:RULES", "human:hello", "ai:Let me look.", 'tool:{"status":"shipped"}']);
  });
});

describe("LangGraph", () => {
  const build = (model: Echo, saver?: MemorySaver) =>
    new StateGraph(MessagesAnnotation)
      .addNode("model", async (s) => ({ messages: [await model.invoke(s.messages)] }))
      .addNode("audit", async () => ({}))
      .addEdge("__start__", "model")
      .addEdge("model", "audit")
      .addEdge("audit", "__end__")
      .compile(saver ? { checkpointer: saver } : {});
  const echo = () => new Echo((m) => [chunk("re: "), chunk(m.at(-1)!.text)]);

  it("sends the whole history to a graph without memory", async () => {
    const model = echo();
    const messages = [say("a"), replied("b"), say("c")];
    expect(await read(build(model), { messages })).toBe("re: c");
    expect(brief(model.seen[0]!)).toEqual(["system:RULES", "human:a", "ai:b", "human:c"]);
  });

  it("keeps one thread per conversation and replaces the instructions", async () => {
    const model = echo();
    const graph = build(model, new MemorySaver());
    const messages = [say("a")];
    expect(await read(graph, { messages, system: "ONE" })).toBe("re: a");
    messages.push(replied("re: a"), say("b"));
    expect(await read(graph, { messages, system: "TWO" })).toBe("re: b");
    expect(brief(model.seen[1]!)).toEqual(["system:TWO", "human:a", "ai:re: a", "human:b"]);
    await read(graph, { messages: [say("z")], conversationId: "c2" });
    expect(brief(model.seen[2]!)).toEqual(["system:RULES", "human:z"]);
  });

  it("corrects the thread after interruptions", async () => {
    const model = echo();
    const graph = build(model, new MemorySaver());
    const first = say("a");
    await read(graph, { messages: [first] });
    // The caller heard only half of the reply.
    const second = say("b");
    const heard: AgentMessage = { ...replied("re:"), interrupted: true };
    await read(graph, { messages: [first, heard, second] });
    expect(brief(model.seen[1]!)).toEqual(["system:RULES", "human:a", "ai:re:", "human:b"]);
    // That reply was never sent: the person kept typing, so the message grew.
    await read(graph, { messages: [first, heard, { ...second, content: "b\nc" }] });
    expect(brief(model.seen[2]!)).toEqual(["system:RULES", "human:a", "ai:re:", "human:b\nc"]);
  });

  it("filters by node and passes context in the config", async () => {
    const model = echo();
    const graph = build(model);
    expect(await read(langgraph(graph, { nodes: ["audit"] }))).toBe("");
    expect(await read(langgraph(graph, { nodes: ["model"], systemMessage: false }))).toBe("re: hello");
    expect(brief(model.seen[1]!)).toEqual(["human:hello"]);
    expect(() => langgraph({})).toThrow(/compile/);
  });

  it("runs a LangChain agent, and stops when asked", async () => {
    const model = echo();
    const agent = createLangChainAgent({ model: model as never, tools: [], checkpointer: new MemorySaver() });
    expect(await read(agent)).toBe("re: hello");
    expect(resolveLLM(agent).tools).toBe(false);
    const stop = new AbortController();
    const it = resolveLLM(agent).stream(request({ signal: stop.signal, conversationId: "c9" }))[Symbol.asyncIterator]();
    await it.next();
    stop.abort();
    await expect((async () => { while (!(await it.next()).done); })()).rejects.toThrow();
  });
});

it("merges neighbours and starts with the person", () => {
  const m = alternate([replied("x"), say("a", "1"), say("b", "2"), replied("r", "3"), replied(" ", "4"), say("c", "5")]);
  expect(m.map((x) => [x.id, x.content])).toEqual([["1", "a\nb"], ["3", "r"], ["5", "c"]]);
});

describe("signs of life", () => {
  /** The empty pieces a brain yields before its first text. */
  async function silent(llm: LLM): Promise<number> {
    let count = 0;
    for await (const t of resolveLLM(llm).stream(request())) {
      if (t) return count;
      count++;
    }
    return count;
  }
  const thinking = [delta({ role: "assistant", reasoning_content: "let me" }), delta({ reasoning_content: " think" }), delta({ content: "hi" }), delta({}, "stop")];

  it("reports hidden thinking of an endpoint", async () => {
    const e = await endpoint([thinking]);
    expect(await silent({ baseUrl: e.baseUrl, model: "m" })).toBeGreaterThanOrEqual(2);
  });
  it("reports hidden thinking of an AI SDK model", async () => {
    const e = await endpoint([thinking]);
    expect(await silent(createOpenAICompatible({ name: "x", baseURL: e.baseUrl })("m"))).toBeGreaterThanOrEqual(2);
  });
  it("reports empty chunks of a LangChain model, and inside a graph", async () => {
    class Thinker extends FakeListChatModel {
      override async *_streamResponseChunks(...a: Parameters<FakeListChatModel["_streamResponseChunks"]>) {
        for (let i = 0; i < 2; i++) {
          const chunk = new ChatGenerationChunk({ text: "", message: new AIMessageChunk({ content: "", additional_kwargs: { reasoning_content: "hm" } }) });
          yield chunk;
          await a[2]?.handleLLMNewToken("", undefined, undefined, undefined, undefined, { chunk });
        }
        yield* super._streamResponseChunks(...a);
      }
    }
    const model = new Thinker({ responses: ["hi"] });
    expect(await silent(model)).toBeGreaterThanOrEqual(2);
    const graph = new StateGraph(MessagesAnnotation).addNode("a", async (s) => ({ messages: [await model.invoke(s.messages)] })).addEdge("__start__", "a").compile();
    expect(await silent(graph)).toBeGreaterThanOrEqual(2);
  });
});

describe("incomplete streams and odd tool results", () => {
  it("does not take a stream that was cut for a whole reply", async () => {
    const cut = await endpoint([[delta({ content: "The price is" })]], "");
    await expect(read({ baseUrl: cut.baseUrl, model: "m" })).rejects.toMatchObject({ code: "llm_failed" });
  });
  it("accepts either end marker", async () => {
    const reason = await endpoint([[delta({ content: "whole" }, "stop")]], "");
    expect(await read({ baseUrl: reason.baseUrl, model: "m" })).toBe("whole");
    const marker = await endpoint([[delta({ content: "whole" })]]);
    expect(await read({ baseUrl: marker.baseUrl, model: "m" })).toBe("whole");
  });
  it("tells the model that a tool ran when its result is not plain JSON", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const [result, text] of [[{ id: 12n }, '{"id":"12"}'], [circular, "cannot be shown"]] as const) {
      const e = await endpoint([toolTurn, doneTurn]);
      await read({ baseUrl: e.baseUrl, model: "m" }, { tools: [{ ...order, execute: () => result }] });
      expect(String(e.seen[1]!.body.messages.at(-1)!.content)).toContain(text);
    }
  });
});
