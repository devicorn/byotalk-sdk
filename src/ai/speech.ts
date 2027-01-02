// The speech layer: whatever is passed as `stt` and `tts` becomes one contract each.
import type { ChatServer } from "../server/index.js";
import { AudioDecoder } from "./audio.js";
import { endpointHeaders, endpointUrl, failure, isAiSdkModel, isEndpoint, isRecord } from "./brain.js";
import { AgentError, type AudioSource, type OpenAICompatible, type SpeechToText, type STT, type STTFunction, type STTRequest, type TextToSpeech, type TTS, type TTSFunction, type TTSRequest } from "./types.js";
import { isUnsure } from "./text.js";

type Rec = Record<string, unknown>;
type Options = Record<string, unknown>;

const RAW_RATE = 24_000;
const HELP = "Pass a Vercel AI SDK model, { baseUrl, model, apiKey } for an OpenAI-compatible endpoint, or a function.";

const fromBase64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
/** Speech APIs want ISO 639-1 ("hi"), settings hold a tag ("hi-IN"). */
const isoLanguage = (tag: string) => tag.split("-")[0]!.toLowerCase();
const nameOf = (m: Rec) => (typeof m.modelId === "string" ? m.modelId : "ai-sdk");

// ------------------------------------------------------------------ speech to text

export function resolveSTT(stt: STT): SpeechToText {
  if (typeof stt === "function") {
    const fn = stt as STTFunction;
    return {
      kind: "byotalk-stt",
      name: fn.name || "function",
      transcribe: async (req) => {
        const r = await fn(req);
        const text = typeof r === "string" ? r : r?.text;
        if (typeof text !== "string") throw new TypeError("The stt function must return a string or { text }");
        return text.trim();
      },
    };
  }
  if (isRecord(stt)) {
    if (stt.kind === "byotalk-stt") return stt as unknown as SpeechToText;
    if (isAiSdkModel(stt, "doGenerate")) return transcription(stt);
    if (isEndpoint(stt)) return endpointSTT(stt);
  }
  throw new AgentError("invalid_config", `stt is not something the agent can use. ${HELP}`);
}

export interface TranscriptionOptions {
  /**
   * AI SDK provider options. The SDK has no common option for the language, so a function can place it:
   * `(language) => ({ deepgram: { language } })`.
   */
  providerOptions?: Options | ((language: string | undefined) => Options);
}

/** A Vercel AI SDK transcription model with options. Without options, pass the model itself as `stt`. */
export function transcription(model: object, options: TranscriptionOptions = {}): SpeechToText {
  if (!isRecord(model) || !isAiSdkModel(model, "doGenerate")) throw new AgentError("invalid_config", "transcription() needs a Vercel AI SDK transcription model");
  const m = model as Rec & { doGenerate(o: Rec): Promise<{ text: string }> };
  return {
    kind: "byotalk-stt",
    name: nameOf(m),
    async transcribe(req) {
      req.signal.throwIfAborted();
      const providerOptions = typeof options.providerOptions === "function" ? options.providerOptions(req.language) : options.providerOptions;
      const r = await m.doGenerate({ audio: req.wav, mediaType: "audio/wav", providerOptions: providerOptions ?? {}, abortSignal: req.signal });
      return r.text.trim();
    },
  };
}

export interface ByotalkSTTOptions {
  /** What callers speak, e.g. `hi` (Hindi and Hinglish), `en`, `es`. A language set in the portal wins. */
  language: string;
}

/**
 * ByoTalk's own speech-to-text as `stt`: no speech provider and no key for one. It hears one language at a time, see
 * `server.speech.languages()`. Put a provider of your own behind it in a list to have a backup.
 */
export function byotalkSTT(server: ChatServer, options: ByotalkSTTOptions): SpeechToText {
  if (typeof (server as Partial<ChatServer> | undefined)?.speech?.transcribe !== "function") throw new AgentError("invalid_config", "byotalkSTT() needs a ChatServer from byotalk/server");
  if (!options?.language) throw new AgentError("invalid_config", "byotalkSTT() needs a `language`, such as { language: \"en\" }");
  return {
    kind: "byotalk-stt",
    name: "byotalk",
    async transcribe(req) {
      req.signal.throwIfAborted();
      try {
        return (await server.speech.transcribe(req.wav, { language: req.language ?? options.language, signal: req.signal })).text.trim();
      } catch (err) {
        if (!(err instanceof Error) || typeof (err as { status?: unknown }).status !== "number") throw err;
        const { status, code } = err as Error & { status: number; code?: string };
        const why = status === 404 ? "this ByoTalk server has no built-in speech-to-text, update it" : err.message;
        throw new AgentError("stt_failed", `ByoTalk speech-to-text answered ${status}${code ? ` ${code}` : ""}: ${why}`, { cause: err });
      }
    },
  };
}

function endpointSTT(e: OpenAICompatible): SpeechToText {
  return {
    kind: "byotalk-stt",
    name: e.model,
    async transcribe(req: STTRequest) {
      // Whisper models can say how sure they are.
      const sure = !!req.strict && /whisper/i.test(e.model);
      const form = new FormData();
      form.set("file", new Blob([req.wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "speech.wav");
      form.set("model", e.model);
      form.set("response_format", sure ? "verbose_json" : "json");
      if (sure) form.set("temperature", "0");
      // Models that take several languages refuse a request that has `language` too.
      if (req.language && !e.body?.languages) form.set("language", isoLanguage(req.language));
      for (const [k, v] of Object.entries(e.body ?? {})) {
        // A list is sent the way forms send lists: `keywords[]=a`, `keywords[]=b`.
        if (Array.isArray(v)) for (const x of v) form.append(`${k}[]`, typeof x === "string" ? x : JSON.stringify(x));
        else form.set(k, typeof v === "string" ? v : JSON.stringify(v));
      }
      // Node reads a form with a file in the background. When the request is cancelled meanwhile, that read throws where
      // nobody can catch it, and the process ends. So the form is turned into bytes first.
      const packed = new Response(form);
      const body = await packed.arrayBuffer();
      req.signal.throwIfAborted();
      const headers = { ...endpointHeaders(e), "content-type": packed.headers.get("content-type")! };
      const res = await fetch(endpointUrl(e, "/audio/transcriptions"), { method: "POST", headers, body, signal: req.signal });
      if (!res.ok) throw new AgentError("stt_failed", await failure("The speech recognition endpoint", res, e.apiKey), { cause: { status: res.status } });
      const r: unknown = await res.json();
      if (!isRecord(r) || typeof r.text !== "string") throw new AgentError("stt_failed", "The speech recognition endpoint returned no text");
      const text = r.text.trim();
      const certainty = sure ? certaintyOf(r.segments) : undefined;
      return certainty !== undefined && isUnsure(text, certainty) ? "" : text;
    },
  };
}

/** How sure a Whisper model is of the whole text, longer parts counting more. */
function certaintyOf(segments: unknown): number | undefined {
  if (!Array.isArray(segments)) return undefined;
  let sum = 0;
  let time = 0;
  for (const s of segments as unknown[]) {
    if (!isRecord(s) || typeof s.avg_logprob !== "number") continue;
    const seconds = Math.max(Number(s.end) - Number(s.start) || 0, 0.1);
    sum += s.avg_logprob * seconds;
    time += seconds;
  }
  return time ? sum / time : undefined;
}

// ------------------------------------------------------------------ text to speech

export function resolveTTS(tts: TTS): TextToSpeech {
  if (typeof tts === "function") {
    const fn = tts as TTSFunction;
    return {
      kind: "byotalk-tts",
      name: fn.name || "function",
      async *speak(req) {
        const r = await fn(req);
        if (isRecord(r) && "audio" in r) yield* decode(r.audio as AudioSource, (r.sampleRate as number | undefined) ?? RAW_RATE);
        else yield* decode(r as AudioSource, RAW_RATE);
      },
    };
  }
  if (isRecord(tts)) {
    if (tts.kind === "byotalk-tts") return tts as unknown as TextToSpeech;
    if (isAiSdkModel(tts, "doGenerate")) return speech(tts);
    if (isEndpoint(tts)) return endpointTTS(tts);
  }
  throw new AgentError("invalid_config", `tts is not something the agent can use. ${HELP}`);
}

export interface SpeechOptions {
  /** What the provider calls the format. Default: `wav`, then `pcm_24000` if the provider refuses it. */
  outputFormat?: string;
  /** For raw PCM. Default: the number in `outputFormat` (`pcm_44100`), else 24000. */
  sampleRate?: number;
  providerOptions?: Options | ((req: TTSRequest) => Options);
}

const rateIn = (format: string) => Number(/_(\d{4,6})(?:_|$)/.exec(format)?.[1] ?? RAW_RATE);

/** A Vercel AI SDK speech model with options. Without options, pass the model itself as `tts`. */
export function speech(model: object, options: SpeechOptions = {}): TextToSpeech {
  if (!isRecord(model) || !isAiSdkModel(model, "doGenerate")) throw new AgentError("invalid_config", "speech() needs a Vercel AI SDK speech model");
  const m = model as Rec & { doGenerate(o: Rec): Promise<{ audio: Uint8Array | string }> };
  // Providers name formats differently. The first one that is accepted is kept.
  const formats = options.outputFormat ? [options.outputFormat] : ["wav", "pcm_24000"];
  return {
    kind: "byotalk-tts",
    name: nameOf(m),
    async *speak(req) {
      const providerOptions = typeof options.providerOptions === "function" ? options.providerOptions(req) : options.providerOptions;
      for (;;) {
        const outputFormat = formats[0]!;
        let audio: Uint8Array | string;
        try {
          ({ audio } = await m.doGenerate({
            text: req.text,
            outputFormat,
            ...(req.voice ? { voice: req.voice } : {}),
            ...(req.speed && req.speed !== 1 ? { speed: req.speed } : {}),
            ...(req.language ? { language: isoLanguage(req.language) } : {}),
            providerOptions: providerOptions ?? {},
            abortSignal: req.signal,
          }));
        } catch (err) {
          const status = isRecord(err) ? err.statusCode : undefined;
          if ((status === 400 || status === 422) && formats[0] === outputFormat && formats.length > 1) {
            formats.shift();
            continue;
          }
          if ((status === 400 || status === 422) && formats[0] !== outputFormat) continue; // another sentence found the format meanwhile
          throw err;
        }
        yield* decode(typeof audio === "string" ? fromBase64(audio) : audio, options.sampleRate ?? rateIn(outputFormat));
        return;
      }
    },
  };
}

function endpointTTS(e: OpenAICompatible): TextToSpeech {
  return {
    kind: "byotalk-tts",
    name: e.model,
    async *speak(req) {
      const voice = req.voice ?? e.body?.voice;
      if (!voice) throw new AgentError("invalid_config", "This speech endpoint needs a voice. Set `voice` in the portal or in code");
      const res = await fetch(endpointUrl(e, "/audio/speech"), {
        method: "POST",
        headers: { "content-type": "application/json", ...endpointHeaders(e) },
        body: JSON.stringify({ response_format: "wav", ...e.body, model: e.model, input: req.text, voice, ...(req.speed && req.speed !== 1 ? { speed: req.speed } : {}) }),
        signal: req.signal,
      });
      if (!res.ok) throw new AgentError("tts_failed", await failure("The speech endpoint", res, e.apiKey), { cause: { status: res.status } });
      yield* decode(res, RAW_RATE);
    },
  };
}

async function* bytesOf(source: AudioSource): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) yield source;
  else if (source instanceof ArrayBuffer) yield new Uint8Array(source);
  else if (source instanceof Response) {
    if (!source.ok) throw new AgentError("tts_failed", await failure("The speech provider", source), { cause: { status: source.status } });
    if (source.body) yield* source.body as unknown as AsyncIterable<Uint8Array>;
  } else if (isRecord(source) && Symbol.asyncIterator in source) yield* source as AsyncIterable<Uint8Array>;
  else throw new TypeError("The tts function must return audio bytes, a stream of bytes or a Response");
}

async function* decode(source: AudioSource, rawRate: number): AsyncGenerator<{ samples: Float32Array; sampleRate: number }> {
  const d = new AudioDecoder(rawRate);
  for await (const bytes of bytesOf(source)) {
    const samples = d.push(bytes);
    if (samples.length) yield { samples, sampleRate: d.sampleRate };
  }
  const samples = d.push(new Uint8Array(0), true);
  if (samples.length) yield { samples, sampleRate: d.sampleRate };
}
