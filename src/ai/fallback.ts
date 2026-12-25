// Several providers for one job (docs/20-AI.md §4.1): when one fails or hangs, the next one answers.
import { isEndpoint, isRecord, resolveLLM } from "./brain.js";
import { guard, IDLE_TIMEOUT_MS, statusOf, STT_TIMEOUT_MS, TEXT_TIMEOUT_MS, TimeoutError, TTS_TIMEOUT_MS } from "./flow.js";
import { resolveSTT, resolveTTS } from "./speech.js";
import { AgentError, type Brain, type LLM, type SpeechToText, type STT, type TextToSpeech, type TTS } from "./types.js";

/** How long a provider that failed is tried last. */
const LIMITED_MS = 60_000;
const FAILED_MS = 30_000;

type Report = (e: AgentError) => void;
type Code = "llm_failed" | "stt_failed" | "tts_failed";

interface Attempt<P, T> {
  open: (provider: P, signal: AbortSignal) => AsyncIterable<T>;
  /** True for a piece that is an answer. After it, no other provider is tried. */
  answers: (piece: T) => boolean;
  /** True when something else rules out another provider, such as a tool that ran. */
  settled?: (provider: P) => boolean;
  signal: AbortSignal;
  /** The time the caller allows for the first answer, shared by all providers. */
  ms: number;
}

class Chain<P extends { readonly name: string }> {
  readonly name: string;
  private readonly restingUntil = new Map<P, number>();

  constructor(
    private readonly providers: P[],
    private readonly code: Code,
    private readonly report: Report,
  ) {
    this.name = providers.map((p) => p.name).join(", ");
  }

  /** Healthy providers as listed, then the resting ones, soonest first. */
  private order(): P[] {
    const now = performance.now();
    const rest = (p: P) => Math.max(0, (this.restingUntil.get(p) ?? 0) - now);
    return this.providers.map((p) => ({ p, rest: rest(p) })).sort((a, b) => a.rest - b.rest).map((x) => x.p);
  }

  async *run<T>(o: Attempt<P, T>): AsyncGenerator<T> {
    const order = this.order();
    for (const [i, p] of order.entries()) {
      const next = order[i + 1];
      let answered = false;
      const settled = () => answered || !next || !!o.settled?.(p);
      let problem: unknown;
      try {
        // The last provider has no limit of its own: the caller's applies.
        for await (const piece of guard((s) => o.open(p, s), { signal: o.signal, ms: o.ms / order.length, busy: settled })) {
          if (!answered && o.answers(piece)) {
            answered = true;
            this.restingUntil.delete(p);
          }
          yield piece;
        }
        if (settled()) return;
        problem = new AgentError(this.code, "The provider returned nothing");
      } catch (e) {
        if (o.signal.aborted || (e instanceof AgentError && e.code === "llm_refused")) throw e;
        const status = statusOf(e);
        // These say that the request was wrong, not that the provider is down.
        if (status !== 400 && status !== 413 && status !== 422) this.restingUntil.set(p, performance.now() + (status === 429 ? LIMITED_MS : FAILED_MS));
        if (settled()) throw e;
        problem = e;
      }
      // Messages of other errors can quote what people wrote. They stay in the cause.
      const why = problem instanceof AgentError || problem instanceof TimeoutError ? `: ${problem.message}` : "";
      this.report(new AgentError(this.code, `"${p.name}" failed, trying "${next!.name}"${why}`, { cause: problem }));
    }
  }
}

const invalid = (message: string) => new AgentError("invalid_config", message);

function resolved<I, P>(what: string, given: I | I[], resolve: (x: I) => P): P[] {
  const list = (Array.isArray(given) ? given : [given]) as I[];
  if (!list.length) throw invalid(`\`${what}\` is an empty list`);
  return list.map(resolve);
}

export function resolveLLMs(llm: LLM | LLM[], report: Report): Brain {
  const brains = resolved("llm", llm, resolveLLM);
  if (brains.length === 1) return brains[0]!;
  // Its tools may have acted before it failed, so nothing can take over from it.
  if (brains.slice(0, -1).some((b) => !b.tools)) throw invalid("A model that runs its own tools (a graph or an agent) can only be the last one in `llm`");
  const chain = new Chain(brains, "llm_failed", report);
  return {
    kind: "byotalk-llm",
    name: chain.name,
    tools: brains.every((b) => b.tools),
    stream(req) {
      const voice = req.channel === "voice";
      let ran = false;
      return chain.run<string>({
        open: (b, signal) => {
          const tools = req.tools.map((t) => ({
            ...t,
            execute: (args: unknown, ctx: typeof req.toolContext) => {
              signal.throwIfAborted(); // another model has taken over
              ran = true;
              return t.execute(args, ctx) as unknown;
            },
          }));
          const text = b.stream({ ...req, tools, toolContext: { ...req.toolContext, signal }, signal });
          // A caller waits for words, so thinking does not extend the limit.
          return voice ? words(text) : text;
        },
        answers: (t) => t.trim() !== "",
        settled: (b) => ran || !b.tools,
        signal: req.signal,
        ms: voice ? TEXT_TIMEOUT_MS.voice : IDLE_TIMEOUT_MS,
      });
    },
  };
}

async function* words(source: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const t of source) if (t) yield t;
}

export function resolveSTTs(stt: STT | STT[], report: Report): SpeechToText {
  const list = resolved("stt", stt, resolveSTT);
  if (list.length === 1) return list[0]!;
  const chain = new Chain(list, "stt_failed", report);
  return {
    kind: "byotalk-stt",
    name: chain.name,
    async transcribe(req) {
      const open = async function* (p: SpeechToText, signal: AbortSignal) {
        yield await p.transcribe({ ...req, signal });
      };
      // No words in the audio is an answer too.
      for await (const text of chain.run({ open, answers: () => true, signal: req.signal, ms: STT_TIMEOUT_MS })) return text;
      return "";
    },
  };
}

export function resolveTTSs(tts: TTS | TTS[], report: Report): TextToSpeech {
  const list = resolved("tts", tts, resolveTTS);
  if (list.length === 1) return list[0]!;
  // The voice of the settings is a name the first provider knows. The others use their own.
  for (const t of (tts as TTS[]).slice(1))
    if (isRecord(t) && isEndpoint(t) && !t.body?.voice) throw invalid(`The fallback speech endpoint "${t.model}" needs its own voice: { body: { voice } }`);
  const chain = new Chain(list, "tts_failed", report);
  return {
    kind: "byotalk-tts",
    name: chain.name,
    speak: (req) =>
      chain.run({
        open: (p, signal) => p.speak({ ...req, voice: p === list[0] ? req.voice : undefined, signal }),
        answers: (a) => a.samples.length > 0,
        signal: req.signal,
        ms: TTS_TIMEOUT_MS,
      }),
  };
}
