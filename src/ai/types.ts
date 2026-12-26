// Public types of `byotalk/ai`.

export type MaybePromise<T> = T | Promise<T>;

export interface AgentUser {
  id: string;
  name: string | null;
  metadata: Record<string, unknown>;
}

export interface AgentMessage {
  /** Stable for a chat message, so frameworks with a memory can recognise it. */
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Assistant only: the caller interrupted, and `content` is what they heard. */
  interrupted?: boolean;
}

export type AgentChannel = "chat" | "voice";

/** Who and what a reply is for. Given to context functions, tools and custom models. */
export interface TurnInfo {
  channel: AgentChannel;
  agentId: string;
  conversationId: string;
  callId?: string;
  /** The person being answered. */
  user: AgentUser;
}

export interface ToolContext extends TurnInfo {
  signal: AbortSignal;
  /** Stops the agent in this conversation until `agent.resume()`: a person takes over. */
  pause: () => Promise<void>;
  /** Calls only: hangs up after the current reply was spoken. */
  endCall?: () => void;
  /**
   * Chat only: adds your own data to the `metadata` of the answer, for example the sources it is based on.
   * Several calls are merged. See `chat.metadata` for the limits.
   */
  setMetadata?: (data: Record<string, unknown>) => void;
}

export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments (an object schema). Omit for a tool without arguments. */
  parameters?: Record<string, unknown>;
  /** The model gets an error when the tool takes longer, and `ctx.signal` aborts. Default 120,000 in chat, 30,000 in calls. */
  timeoutMs?: number;
  // Arguments come from a model: validate what matters.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute: (args: any, ctx: ToolContext) => unknown;
}

export interface LLMRequest extends TurnInfo {
  /** Complete instructions, portal rules last. */
  system: string;
  /** Oldest first, starts with a user message, roles alternate. */
  messages: AgentMessage[];
  tools: AgentTool[];
  toolContext: ToolContext;
  signal: AbortSignal;
}

export type LLMFunction = (req: LLMRequest) => MaybePromise<string | AsyncIterable<string>>;

/** Any endpoint that speaks the OpenAI API: OpenRouter, DeepSeek, GLM, Groq, Together, Ollama, vLLM, a gateway. */
export interface OpenAICompatible {
  /** Up to and including the version, e.g. `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Extra fields for the request body, e.g. `{ temperature: 0.3 }`. For speech to text, a list becomes repeated fields: `{ keywords: ["ByoTalk"] }`. */
  body?: Record<string, unknown>;
}

/**
 * A LangChain chat model, a LangGraph graph, a LangChain agent, a Vercel AI SDK model, an OpenAI-compatible
 * endpoint, or a function. Framework objects are recognised by shape, so their packages stay optional.
 */
export type LLM = LLMFunction | OpenAICompatible | Brain | FrameworkModel;

/** An object of LangChain, LangGraph or the Vercel AI SDK. Checked when the agent is created. */
export type FrameworkModel = object;

/** What every model is reduced to. */
export interface Brain {
  readonly kind: "byotalk-llm";
  readonly name: string;
  /** False when the framework runs its own tools and `tools` cannot be added. */
  readonly tools: boolean;
  /** Pieces of the reply. An empty piece means "still working" (thinking, a tool step) and is not sent. */
  stream(req: LLMRequest): AsyncIterable<string>;
}

// ------------------------------------------------------------------ speech

export interface STTRequest {
  /** A complete 16 kHz mono 16-bit WAV file. */
  wav: Uint8Array;
  /** The same audio as samples. */
  pcm: Int16Array;
  sampleRate: number;
  /** From the settings, e.g. `hi-IN`. Undefined: let the provider detect it. */
  language?: string;
  /** True with `calls.noise: "strict"`: rather return "" than words you are not sure about. */
  strict?: boolean;
  signal: AbortSignal;
}
/** When the next provider of a list in `stt` is asked. */
export interface STTBackup {
  /** The next one is asked too when there is no answer after this time. `false`: only when one fails. Default 1200. */
  afterMs?: number | false;
  /**
   * True when the first one is the best and the others only help out: being slow once does not cost it its place, and
   * while it still listens, "nobody spoke" from another one does not count. Default false: the faster one goes first for a while.
   */
  keepFirst?: boolean;
}
export type STTFunction = (req: STTRequest) => MaybePromise<string | { text: string }>;

export interface TTSRequest {
  text: string;
  voice?: string;
  language?: string;
  /** 1 is normal. */
  speed?: number;
  signal: AbortSignal;
}
type Bytes = Uint8Array | ArrayBuffer;
export type AudioSource = Bytes | Response | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
/**
 * WAV of any rate, or raw 16-bit little-endian mono PCM. Raw PCM needs its `sampleRate` (default 24000).
 * MP3, Ogg and other compressed formats are refused: ask the provider for WAV or PCM.
 */
export type TTSFunction = (req: TTSRequest) => MaybePromise<AudioSource | { audio: AudioSource; sampleRate?: number }>;

export interface SpeechToText {
  readonly kind: "byotalk-stt";
  readonly name: string;
  transcribe(req: STTRequest): Promise<string>;
}
export interface TextToSpeech {
  readonly kind: "byotalk-tts";
  readonly name: string;
  /** Mono samples in -1..1 at the given rate, in pieces of any size. */
  speak(req: TTSRequest): AsyncIterable<{ samples: Float32Array; sampleRate: number }>;
}
export type STT = STTFunction | OpenAICompatible | SpeechToText | FrameworkModel;
export type TTS = TTSFunction | OpenAICompatible | TextToSpeech | FrameworkModel;

export interface Voice {
  /** The id the TTS provider expects. */
  id: string;
  name: string;
  language?: string;
}

// ------------------------------------------------------------------ settings

/** What the portal can set. A field the portal leaves empty falls back to the value given in code. */
export interface AgentSettings {
  chatEnabled: boolean;
  callsEnabled: boolean;
  rules: string | null;
  greeting: string | null;
  fallback: string | null;
  language: string | null;
  voice: string | null;
  speed: number | null;
  replyLength: "short" | "medium" | "long" | null;
  interruptions: "off" | "low" | "normal" | "high" | null;
  pauseMs: number | null;
  /** How many earlier messages of the chat the agent knows in a call. */
  callHistory: number | null;
  /** Write what was said in a call into its chat. */
  callTranscript: boolean | null;
  /** The agent says goodbye and leaves after this many minutes. */
  maxCallMinutes: number | null;
}

/** Problems a provider or the setup caused. Never contains keys or what people said. */
export class AgentError extends Error {
  constructor(
    readonly code: "invalid_config" | "unsupported_server" | "llm_failed" | "llm_refused" | "stt_failed" | "tts_failed" | "call_failed" | "internal",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AgentError";
  }
}
