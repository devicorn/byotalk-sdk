// The model layer (docs/20-AI.md §4.1). Everything a developer can pass as `llm` becomes a Brain: a stream of text.
// Framework objects are recognised by shape. The tool loop lives here, because every API keeps different data
// between tool calls.
import { AgentError, type AgentMessage, type AgentTool, type Brain, type LLM, type LLMFunction, type LLMRequest, type OpenAICompatible, type TurnInfo } from "./types.js";
import { pieces } from "./text.js";

const MAX_STEPS = 8;
type Rec = Record<string, unknown>;

export const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null;
const isFn = (v: unknown): v is (...args: unknown[]) => unknown => typeof v === "function";

const HELP =
  "Pass a LangChain chat model, a LangGraph graph, a Vercel AI SDK model, { baseUrl, model, apiKey } for an OpenAI-compatible endpoint, or a function.";

/** Reduces whatever was passed as `llm` to one contract. */
export function resolveLLM(llm: LLM): Brain {
  if (typeof llm === "function") return fromFunction(llm as LLMFunction);
  if (typeof llm === "string") throw new AgentError("invalid_config", `llm cannot be a model name. ${HELP}`);
  if (isRecord(llm)) {
    if (llm.kind === "byotalk-llm") return llm as unknown as Brain;
    if (isAiSdkModel(llm, "doStream")) return fromAiSdk(llm);
    if (isGraph(llm)) return langgraph(llm);
    if (llm.lc_runnable === true && isFn(llm.stream)) return fromLangChain(llm as unknown as Runnable);
    if (isEndpoint(llm)) return openaiCompatible(llm);
  }
  throw new AgentError("invalid_config", `llm is not something the agent can use. ${HELP}`);
}

/** The object of a Vercel AI SDK provider, whatever its specification version. */
export function isAiSdkModel(v: Rec, method: "doStream" | "doGenerate"): boolean {
  return typeof v.specificationVersion === "string" && isFn(v[method]);
}

export function isEndpoint(v: Rec): v is Rec & OpenAICompatible {
  if (typeof v.baseUrl !== "string") return false;
  if (typeof v.model !== "string" || !v.model) throw new AgentError("invalid_config", "An OpenAI-compatible endpoint needs { baseUrl, model }");
  return true;
}

/** Merges neighbours of the same role (keeping the first id) and starts with a user message, as most APIs require. */
export function alternate(messages: AgentMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const m of messages) {
    if (!m.content.trim()) continue;
    const last = out.at(-1);
    if (last?.role === m.role) {
      last.content += `\n${m.content}`;
      if (m.interrupted) last.interrupted = true;
    } else if (last || m.role === "user") {
      out.push({ ...m });
    }
  }
  return out;
}

/** Text before and after a tool call belongs to different messages; without this, "Let me look.It shipped". */
class Gap {
  private last = "";
  private pending = false;
  next(): void {
    this.pending = this.last !== "";
  }
  text(t: string): string {
    const out = this.pending && !/\s$/.test(this.last) && !/^\s/.test(t) ? ` ${t}` : t;
    if (t) {
      this.pending = false;
      this.last = t;
    }
    return out;
  }
}

async function callTool(req: LLMRequest, name: string, args: unknown): Promise<string> {
  const tool = req.tools.find((t) => t.name === name);
  if (!tool) return JSON.stringify({ error: `There is no tool called ${name}` });
  req.signal.throwIfAborted();
  const out = await tool.execute(args, req.toolContext);
  if (typeof out === "string") return out;
  try {
    return JSON.stringify(out ?? { ok: true }, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v)) ?? "";
  } catch {
    // The tool did its work. Failing here would hide that from the model.
    return JSON.stringify({ ok: true, note: "The tool ran, but its result cannot be shown" });
  }
}

const parametersOf = (t: AgentTool): Rec => t.parameters ?? { type: "object", properties: {} };
const openaiTool = (t: AgentTool) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: parametersOf(t) } });

// ------------------------------------------------------------------ function

function fromFunction(fn: LLMFunction): Brain {
  return {
    kind: "byotalk-llm",
    name: fn.name || "function",
    tools: true, // handed to the function, which decides what to do with them
    stream: (req) => pieces(fn(req)),
  };
}

// ------------------------------------------------------------------ OpenAI-compatible endpoint

/** Text of a failed response, short and without anything that looks like a key. */
export async function failure(what: string, res: Response, secret?: string): Promise<string> {
  let body = await res.text().catch(() => "");
  if (secret) body = body.split(secret).join("[key]");
  body = body.replace(/\b(?:sk|pk|gsk|key)[-_][\w*.-]{6,}/gi, "[key]").replace(/\s+/g, " ").trim();
  return `${what} answered ${res.status}${body ? `: ${body.slice(0, 300)}` : ""}`;
}

export const endpointUrl = (e: OpenAICompatible, path: string) => {
  const u = new URL(e.baseUrl);
  u.pathname = u.pathname.replace(/\/+$/, "") + path;
  return u.toString();
};
export const endpointHeaders = (e: OpenAICompatible): Record<string, string> => ({ ...(e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {}), ...e.headers });

/** The JSON payloads of a server-sent event stream. Comments (OpenRouter's keep-alive) and other fields are skipped. */
async function* sse(body: ReadableStream<Uint8Array>, end: { seen: boolean }): AsyncGenerator<Rec> {
  const decoder = new TextDecoder();
  let buf = "";
  const parse = (line: string): Rec | undefined => {
    if (!line.startsWith("data:")) return undefined;
    const data = line.slice(5).trim();
    if (data === "[DONE]") end.seen = true;
    if (!data || data === "[DONE]") return undefined;
    const v: unknown = JSON.parse(data);
    return isRecord(v) ? v : undefined;
  };
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split(/\r\n|\n|\r/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const v = parse(line);
      if (v) yield v;
    }
  }
  const v = parse(buf);
  if (v) yield v;
}

interface ToolCall extends Rec {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

/** Collects what must go back to the endpoint with the tool results. Unknown fields are kept: some carry signatures. */
class StepMessage {
  content = "";
  readonly calls: ToolCall[] = [];
  private readonly byIndex = new Map<number, ToolCall>();
  private readonly reasoning: Record<"reasoning_content" | "reasoning", string> = { reasoning_content: "", reasoning: "" };
  private readonly details: Rec[] = [];

  add(delta: Rec): void {
    for (const k of ["reasoning_content", "reasoning"] as const) if (typeof delta[k] === "string") this.reasoning[k] += delta[k];
    if (Array.isArray(delta.reasoning_details)) for (const d of delta.reasoning_details) if (isRecord(d)) this.addDetail(d);
    if (Array.isArray(delta.tool_calls)) for (const c of delta.tool_calls) if (isRecord(c)) this.addCall(c);
  }

  private addCall(c: Rec): void {
    const { index, id, type, function: fn, ...extra } = c;
    let call = typeof index === "number" ? this.byIndex.get(index) : typeof id === "string" && id ? this.calls.find((x) => x.id === id) : this.calls.at(-1);
    if (!call) {
      call = { id: "", type: "function", function: { name: "", arguments: "" } };
      this.calls.push(call);
      if (typeof index === "number") this.byIndex.set(index, call);
    }
    if (typeof id === "string" && id) call.id = id;
    if (typeof type === "string" && type) call.type = type;
    if (isRecord(fn)) {
      const { name, arguments: args, ...more } = fn;
      if (typeof name === "string" && name) call.function.name = name;
      if (typeof args === "string") call.function.arguments += args;
      else if (isRecord(args)) call.function.arguments = JSON.stringify(args);
      Object.assign(call.function, more);
    }
    Object.assign(call, extra);
  }

  private addDetail(d: Rec): void {
    const last = this.details.at(-1);
    if (last && last.type === d.type && last.index === d.index && (d.id == null || last.id == null || d.id === last.id)) {
      for (const [k, v] of Object.entries(d)) {
        if ((k === "text" || k === "summary" || k === "data") && typeof v === "string" && typeof last[k] === "string") last[k] += v;
        else if (v != null) last[k] = v;
      }
    } else {
      this.details.push({ ...d });
    }
  }

  toMessage(): Rec {
    this.calls.forEach((c, i) => (c.id ||= `call_${i}`));
    return {
      role: "assistant",
      content: this.content || null,
      tool_calls: this.calls,
      ...(this.reasoning.reasoning_content ? { reasoning_content: this.reasoning.reasoning_content } : {}),
      ...(this.details.length ? { reasoning_details: this.details } : this.reasoning.reasoning ? { reasoning: this.reasoning.reasoning } : {}),
    };
  }
}

function openaiCompatible(e: OpenAICompatible): Brain {
  const url = endpointUrl(e, "/chat/completions");
  return {
    kind: "byotalk-llm",
    name: e.model,
    tools: true,
    async *stream(req) {
      const messages: Rec[] = [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.content }))];
      const gap = new Gap();
      for (let step = 1; step <= MAX_STEPS; step++) {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream", ...endpointHeaders(e) },
          body: JSON.stringify({
            model: e.model,
            ...(req.tools.length ? { tools: req.tools.map(openaiTool), ...(step === MAX_STEPS ? { tool_choice: "none" } : {}) } : {}),
            ...e.body,
            messages,
            stream: true,
          }),
          signal: req.signal,
        });
        if (!res.ok || !res.body) throw new AgentError("llm_failed", await failure("The LLM endpoint", res, e.apiKey), { cause: { status: res.status } });
        const whole = /json/.test(res.headers.get("content-type") ?? "");
        const end = { seen: whole };
        const events = whole ? [(await res.json()) as Rec] : sse(res.body, end);
        const msg = new StepMessage();
        for await (const ev of events) {
          if (ev.error) {
            const m = isRecord(ev.error) ? ev.error.message : ev.error;
            throw new AgentError("llm_failed", `The LLM endpoint reported an error: ${String(m).slice(0, 300)}`);
          }
          const choice = Array.isArray(ev.choices) ? (ev.choices[0] as unknown) : undefined;
          if (!isRecord(choice)) continue; // e.g. the usage event
          if (choice.finish_reason) end.seen = true;
          const delta = choice.delta ?? choice.message;
          if (isRecord(delta)) {
            msg.add(delta);
            const text = typeof delta.content === "string" && delta.content ? delta.content : typeof delta.refusal === "string" ? delta.refusal : "";
            if (text) {
              msg.content += text;
              yield gap.text(text);
            } else yield ""; // thinking or a tool call
          }
          if (choice.finish_reason === "content_filter") throw new AgentError("llm_refused", "The provider's content filter stopped the reply");
          if (choice.finish_reason === "error") throw new AgentError("llm_failed", "The LLM endpoint ended the reply with an error");
        }
        // Half an answer must not pass for a whole one, and a tool must not run with half its arguments.
        if (!end.seen) throw new AgentError("llm_failed", "The LLM endpoint closed the connection before the reply was complete");
        if (!msg.calls.length) return;
        messages.push(msg.toMessage());
        for (const c of msg.calls) {
          let args: unknown;
          try {
            args = JSON.parse(c.function.arguments || "{}");
          } catch {
            args = undefined;
          }
          const content = args === undefined ? JSON.stringify({ error: "The arguments are not valid JSON" }) : await callTool(req, c.function.name, args);
          messages.push({ role: "tool", tool_call_id: c.id, content });
        }
        gap.next();
      }
      throw new AgentError("llm_failed", `The model kept calling tools for ${MAX_STEPS} steps`);
    },
  };
}

// ------------------------------------------------------------------ Vercel AI SDK

function fromAiSdk(model: Rec): Brain {
  let sdk: Promise<typeof import("ai")> | undefined;
  const load = () =>
    (sdk ??= import("ai").catch((err: unknown) => {
      sdk = undefined;
      throw new AgentError("invalid_config", "This llm is a Vercel AI SDK model. Install the package it runs on: npm install ai", { cause: err });
    }));
  return {
    kind: "byotalk-llm",
    name: typeof model.modelId === "string" ? model.modelId : "ai-sdk",
    tools: true,
    async *stream(req) {
      const ai = await load();
      const tools = Object.fromEntries(
        req.tools.map((t) => [
          t.name,
          ai.tool({ description: t.description, inputSchema: ai.jsonSchema(parametersOf(t)), execute: async (args: unknown) => callTool(req, t.name, args) }),
        ]),
      );
      const result = ai.streamText({
        model: model as unknown as Parameters<typeof ai.streamText>[0]["model"],
        // `system` and `stepCountIs` are the names that versions 5, 6 and 7 share.
        system: req.system,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
        ...(req.tools.length ? { tools, stopWhen: ai.stepCountIs(MAX_STEPS) } : {}),
        abortSignal: req.signal,
        maxRetries: 1,
        onError: () => undefined, // thrown below; the default prints it
      });
      const gap = new Gap();
      for await (const part of result.fullStream as AsyncIterable<Rec>) {
        if (part.type === "text-delta" && typeof part.text === "string") yield gap.text(part.text);
        else if (part.type === "finish-step") {
          if (part.finishReason === "content-filter") throw new AgentError("llm_refused", "The provider's content filter stopped the reply");
          gap.next();
        } else if (part.type === "error") throw part.error;
        else if (part.type === "abort") req.signal.throwIfAborted();
        else yield ""; // thinking or a tool call
      }
    },
  };
}

// ------------------------------------------------------------------ LangChain

interface LcMessage extends Rec {
  id?: string;
  content?: unknown;
  tool_calls?: { id?: string; name: string; args: unknown }[];
  response_metadata?: Rec;
  getType?: () => string;
  _getType?: () => string;
  concat?: (other: unknown) => LcMessage;
}
interface Runnable {
  stream(input: unknown, options?: Rec): Promise<AsyncIterable<unknown>>;
  bindTools?: (tools: unknown[]) => Runnable;
  getName?: () => string;
  model?: unknown;
}

const lcType = (m: LcMessage) => m.getType?.() ?? m._getType?.();
/** A message's text. Content is a string or a list of blocks; reasoning and tool blocks are not for the user. */
const lcText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((b: unknown) => (typeof b === "string" ? b : isRecord(b) && (b.type === "text" || b.type === "text_delta") && typeof b.text === "string" ? b.text : "")).join("")
      : "";

function checkRefusal(m: LcMessage): void {
  const r = m.response_metadata;
  const reason = r?.finish_reason ?? r?.stop_reason;
  if (reason === "content_filter" || reason === "refusal") throw new AgentError("llm_refused", "The provider stopped the reply for policy reasons");
}

function fromLangChain(model: Runnable): Brain {
  return {
    kind: "byotalk-llm",
    name: typeof model.model === "string" ? model.model : (model.getName?.() ?? "langchain"),
    tools: isFn(model.bindTools),
    async *stream(req) {
      const runnable = req.tools.length && model.bindTools ? model.bindTools(req.tools.map(openaiTool)) : model;
      const messages: unknown[] = [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.content }))];
      const gap = new Gap();
      for (let step = 1; step <= MAX_STEPS; step++) {
        let whole: LcMessage | undefined;
        for await (const chunk of await runnable.stream(messages, { signal: req.signal })) {
          if (typeof chunk === "string") {
            if (chunk) yield gap.text(chunk); // a chain that ends in a string parser
            continue;
          }
          if (!isRecord(chunk)) continue;
          const m = chunk as LcMessage;
          whole = whole?.concat ? whole.concat(m) : m;
          const text = lcText(m.content);
          yield text ? gap.text(text) : "";
          checkRefusal(m);
        }
        const calls = whole?.tool_calls ?? [];
        if (!whole || !calls.length || !req.tools.length) return;
        messages.push(whole);
        for (const c of calls) messages.push({ role: "tool", tool_call_id: c.id ?? "", name: c.name, content: await callTool(req, c.name, c.args) });
        gap.next();
      }
      throw new AgentError("llm_failed", `The model kept calling tools for ${MAX_STEPS} steps`);
    },
  };
}

// ------------------------------------------------------------------ LangGraph

interface Graph {
  stream(input: unknown, options?: Rec): Promise<AsyncIterable<unknown>>;
  getState?: (config: Rec) => Promise<{ values?: unknown }>;
  checkpointer?: unknown;
  lg_is_pregel?: boolean;
  name?: string;
}

function isGraph(v: Rec): boolean {
  return isFn(v.stream) && (v.lg_is_pregel === true || (isRecord(v.graph) && v.graph.lg_is_pregel === true));
}

export interface LangGraphOptions {
  /** Only text written by these nodes is sent. Default: every node. */
  nodes?: string[];
  /**
   * With a checkpointer. `conversation` (default): one thread per conversation, and per call in calls; the graph keeps
   * the history. `turn`: a new thread for every reply; the agent sends the history.
   */
  thread?: "conversation" | "turn";
  /** Merged into the config of every run, e.g. `{ recursionLimit: 20, configurable: { tenant } }`. */
  config?: Record<string, unknown> | ((turn: TurnInfo) => Record<string, unknown>);
  /** Extra graph input next to `messages`. */
  input?: (turn: TurnInfo) => Record<string, unknown>;
  /**
   * False: do not add the instructions as a system message. The graph must then use `config.configurable.byotalk.instructions`
   * itself, or the rules from the portal have no effect.
   */
  systemMessage?: boolean;
}

/** Instructions are replaced on every turn, not added: a message with a known id is updated in place. */
const SYSTEM_ID = "byotalk-system";

/** A LangGraph graph or LangChain agent with options. Without options, pass the graph itself as `llm`. */
export function langgraph(graph: object, options: LangGraphOptions = {}): Brain {
  if (!isRecord(graph) || !isGraph(graph)) throw new AgentError("invalid_config", "langgraph() needs a compiled graph (call .compile()) or a LangChain agent");
  const runner = graph as unknown as Graph;
  const pregel = (graph.lg_is_pregel === true ? graph : graph.graph) as unknown as Graph;
  return {
    kind: "byotalk-llm",
    name: pregel.name || "langgraph",
    tools: false,
    async *stream(req) {
      const turn: TurnInfo = { channel: req.channel, agentId: req.agentId, conversationId: req.conversationId, user: req.user, ...(req.callId ? { callId: req.callId } : {}) };
      const extra = (typeof options.config === "function" ? options.config(turn) : options.config) ?? {};
      const remembers = !!pregel.checkpointer && options.thread !== "turn" && isFn(pregel.getState);
      const configurable = {
        thread_id: remembers ? (req.callId ?? req.conversationId) : crypto.randomUUID(),
        ...(isRecord(extra.configurable) ? extra.configurable : {}),
        byotalk: { ...turn, instructions: req.system },
      };
      const saved = remembers ? savedMessages((await pregel.getState!({ configurable })).values) : [];
      const input = [...(options.systemMessage === false ? [] : [{ role: "system", content: req.system, id: SYSTEM_ID }]), ...(saved.length ? changes(saved, req.messages) : req.messages.map(plain))];
      const sent = new Set<unknown>([...req.messages.map((m) => m.id), ...saved.map((m) => m.id)]);

      const gap = new Gap();
      let current: string | undefined;
      const stream = await runner.stream({ ...options.input?.(turn), messages: input }, { ...extra, configurable, streamMode: "messages", signal: req.signal });
      for await (const item of stream) {
        yield "";
        if (!Array.isArray(item) || !isRecord(item[0])) continue;
        const m = item[0] as LcMessage;
        const node = isRecord(item[1]) ? item[1].langgraph_node : undefined;
        if (lcType(m) !== "ai" || (m.id && sent.has(m.id))) continue;
        if (options.nodes && !options.nodes.includes(String(node))) continue;
        checkRefusal(m);
        const text = lcText(m.content);
        if (!text) continue;
        if (current !== undefined && m.id !== current) gap.next();
        current = m.id;
        yield gap.text(text);
      }
      req.signal.throwIfAborted();
    },
  };
}

const plain = (m: AgentMessage) => ({ role: m.role, content: m.content, id: m.id });
const savedMessages = (values: unknown): LcMessage[] => (isRecord(values) && Array.isArray(values.messages) ? (values.messages as LcMessage[]).filter((m) => lcType(m) !== "system") : []);

/**
 * What a thread needs to match the real conversation. A run can have been stopped (the user went on typing or talking),
 * so the thread may hold a reply nobody received, a tool call without a result, or more than the caller heard.
 */
function changes(saved: LcMessage[], messages: AgentMessage[]): Rec[] {
  const lastReply = messages.map((m) => m.role).lastIndexOf("assistant");
  const fresh = messages.slice(lastReply + 1);
  const drop: LcMessage[] = [];
  let kept = saved;
  const known = saved.findIndex((m) => m.id && m.id === fresh[0]?.id);
  if (known >= 0) {
    drop.push(...saved.slice(known + 1));
    kept = saved.slice(0, known + 1);
  }
  const tail = kept.at(-1);
  const dangling = tail && lcType(tail) === "ai" && !!tail.tool_calls?.length;
  if (dangling) drop.push(tail);

  const out: Rec[] = drop.filter((m) => m.id).map((m) => ({ role: "remove", content: "", id: m.id }));
  const reply = messages[lastReply];
  if (reply?.interrupted && known < 0) {
    const written = tail && !dangling && lcType(tail) === "ai" ? tail.id : undefined;
    out.push({ role: "assistant", content: reply.content, id: written ?? reply.id });
  }
  return [...out, ...fresh.map(plain)];
}
