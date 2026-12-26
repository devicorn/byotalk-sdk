// Text handling shared by chat and calls: what a model writes is not always what should be said.

/** Removes a leading `<think>…</think>` block, which some open models put in the reply itself. */
export async function* withoutThinking(source: AsyncIterable<string>): AsyncGenerator<string> {
  const OPEN = "<think>";
  const CLOSE = "</think>";
  let state: "start" | "inside" | "text" = "start";
  let buf = "";
  let trim = true;
  for await (const piece of source) {
    if (!piece) continue;
    if (state === "text") {
      const out = trim ? piece.trimStart() : piece;
      if (out) {
        trim = false;
        yield out;
      }
      continue;
    }
    buf += piece;
    if (state === "start") {
      const head = buf.trimStart();
      if (head.length < OPEN.length && OPEN.startsWith(head)) continue;
      if (head.startsWith(OPEN)) {
        state = "inside";
        buf = head.slice(OPEN.length);
      } else {
        state = "text";
        trim = false;
        yield head;
        continue;
      }
    }
    const end = buf.indexOf(CLOSE);
    if (end < 0) {
      buf = buf.slice(-(CLOSE.length - 1)); // enough to find a tag split over two pieces
      continue;
    }
    state = "text";
    const rest = buf.slice(end + CLOSE.length).trimStart();
    if (rest) {
      trim = false;
      yield rest;
    }
  }
  if (state === "start" && buf.trim()) yield buf.trimStart();
}

/**
 * Leaves out a sentence that only leads up to a tool, such as "Let me check that" or the model's own plan. Callers hear
 * a filler there. The first sentence of every step waits until the next one starts, which takes the model a moment.
 * `tools`: how many tools ran so far. `keep`: the tool ends the conversation, so the sentence before it is a goodbye.
 */
export async function* withoutLeadIn(source: AsyncIterable<string>, o: { tools: () => number; keep: () => boolean }): AsyncGenerator<string> {
  let held = "";
  let holding = true;
  let seen = o.tools();
  for await (const piece of source) {
    if (o.tools() !== seen) {
      if (o.keep()) {
        if (held) yield held;
        held = "";
      }
      // Without an answer after the tool, the sentence before it is all there is.
      if (!piece.trim()) continue;
      seen = o.tools();
      held = "";
      holding = true;
    }
    if (!holding) {
      yield piece;
      continue;
    }
    held += piece;
    if (/[.!?।؟。！？…]["'”’)\]]*\s+\S/u.test(held)) {
      holding = false;
      yield held;
      held = "";
    }
  }
  if (held) yield held;
}

/** Markdown, links and emoji read aloud sound broken. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+•])\s+/gm, "")
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, "")
    .replace(/\s*\|\s*/g, ", ")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?!\w)/g, "$1$2")
    .replace(/(^|\W)_(?!\s)([^_\n]+)(?<!\s)_(?!\w)/g, "$1$2")
    // The joiner, selector and keycap characters only shape emoji here; a joiner inside Indic text must stay.
    .replace(/(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}])(?:\u200D|\uFE0F|\u20E3)*/gu, "")
    .replace(/[\uFE0F\u20E3]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[,\s]+/, "")
    .trim();
}

const ABBREVIATION = /(?:^|[\s(])(?:mr|mrs|ms|dr|prof|st|sr|jr|vs|no|rs|approx|dept|e\.g|i\.e|etc|inc|ltd|a\.m|p\.m|[a-z])\.$/i;
const END = /[.!?…।॥؟。！？]/;
const WIDE_END = /[。！？]/;
const MIN_CHARS = 12;
const MAX_CHARS = 240;

/** Cuts a stream of text into sentences, so the first one can be spoken while the rest is being written. */
export class SentenceChunker {
  private buf = "";

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (let cut = this.boundary(); cut > 0; cut = this.boundary()) {
      const s = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      if (s) out.push(s);
    }
    return out;
  }

  flush(): string[] {
    const s = this.buf.trim();
    this.buf = "";
    return s ? [s] : [];
  }

  private boundary(): number {
    const b = this.buf;
    for (let i = 0; i < b.length; i++) {
      const c = b[i]!;
      if (c === "\n" && b.slice(0, i).trim()) return i + 1;
      if (!END.test(c)) continue;
      let j = i + 1;
      while (j < b.length && /["'”’)\]*_]/.test(b[j]!)) j++;
      // A digit or letter may still follow ("3.5", "example.com"): decide when the next character is known.
      if (!WIDE_END.test(c) && (j >= b.length || !/\s/.test(b[j]!))) continue;
      const head = b.slice(0, i + 1);
      if (c === "." && (ABBREVIATION.test(head) || /(?:^|\n)\s*\d+\.$/.test(head))) continue;
      if (head.trim().length < MIN_CHARS) continue;
      return j;
    }
    if (b.length <= MAX_CHARS) return 0;
    const part = b.slice(0, MAX_CHARS);
    const comma = Math.max(part.lastIndexOf(", "), part.lastIndexOf("; "), part.lastIndexOf(": "), part.lastIndexOf(" – "));
    const space = part.lastIndexOf(" ");
    return comma > MAX_CHARS / 3 ? comma + 1 : space > 0 ? space + 1 : MAX_CHARS;
  }
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}'\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

const LISTENING = new Set(
  ("hm hmm hmmm mhm mm mmm mmhm uh uhuh huh ah oh ok okay k yeah yep yup yes right sure alright cool nice great good fine really wow i see got it " +
    "haan han haa ha hanji haanji ji accha acha achha theek thik hai sahi bilkul हाँ हां हा जी अच्छा ठीक है सही बिल्कुल हम्म हूँ हूं ओके ओह").split(" "),
);

// What speech recognition invents for noise, from the subtitles it was trained on. Nobody says these to an agent.
const INVENTED =
  /^(?:(?:thank you|thanks)(?: so much| very much)? for (?:watching|viewing)(?: (?:the|this|my) video)?|(?:please )?(?:like and )?subscribe(?: to (?:my|the|our) channel)?|(?:subtitles|captions|transcribed|transcription) by .*|.*amara\.org.*|ご視聴ありがとうございました|字幕.*)[\s.!。！]*$/iu;

/** Only a sound in brackets ("[Music]", "(coughs)", "*sighs*"), or a sentence that recognizers write for noise. */
export function isInvented(text: string): boolean {
  const t = text.trim();
  return INVENTED.test(t) || (t !== "" && !/[\p{L}\p{N}]/u.test(t.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪[^♪]*♪?/gu, "")));
}

/** Nobody says more letters in a second than this. */
const LETTERS_PER_SECOND = 32;

/**
 * For `calls.noise: "strict"`: text that does not fit the sound. Recognizers sometimes repeat one phrase over and over,
 * or write far more words than anyone can say in that time.
 */
export function isMadeUp(text: string, seconds: number): boolean {
  const letters = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if (seconds > 0 && letters > 40 && letters / seconds > LETTERS_PER_SECOND) return true;
  const w = words(text);
  if (w.length < 12) return false;
  const threes = w.slice(2).map((x, i) => `${w[i]!} ${w[i + 1]!} ${x}`);
  return new Set(threes).size < threes.length / 2;
}

/** The certainty of Whisper models (average log probability): noise lies at -0.8 and below, speech at -0.5 and above. */
const UNSURE = -0.8;
/** What they write most often when nobody speaks needs more certainty. */
const UNSURE_FILLER = -0.5;
const FILLER = /^(ok(ay)?|you|(ok(ay)? )?thank(s| you)( (very|so) much)?|(good)?bye|so|the|शुक्रिया|धन्यवाद)$/;

/** For `calls.noise: "strict"`: true when the model that wrote `text` was hardly sure of it. */
export function isUnsure(text: string, certainty: number): boolean {
  return certainty < (FILLER.test(words(text).join(" ")) ? UNSURE_FILLER : UNSURE);
}

/** "hmm", "ok", "haan": the listener follows, and does not want to take over. */
export function isBackchannel(text: string): boolean {
  const w = words(text);
  return w.length > 0 && w.length <= 4 && w.every((x) => LISTENING.has(x));
}

const OPEN_ENDED = new Set(
  ("a an the and or but so because if when while that which who with without to of for from in on at by about is are am was were be my your our their his her its " +
    "i'm it's um uh umm uhh er like um, then than as into " +
    "aur ya lekin magar kyunki kyonki ki ke ka ko se mein main mera meri mere agar to toh jo matlab " +
    "और या लेकिन मगर क्योंकि कि के का की को से में मैं मेरा मेरी मेरे अगर तो जो मतलब").split(" "),
);

/** The words so far do not look like a finished thought, so a longer pause is allowed. */
export function looksUnfinished(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/(,|-|–|:|\.\.\.|…)$/.test(t)) return true;
  if (/[?!।؟？！]$/.test(t)) return false;
  const last = words(t).at(-1);
  return last !== undefined && OPEN_ENDED.has(last);
}

/** The words so far end like a complete sentence, so a shorter pause is enough. People pause while they read out a number. */
export function looksFinished(text: string): boolean {
  return !/\p{N}[.।]?$/u.test(text.trim()) && /[.!?।॥؟。！？]["'”’)\]]*$/.test(text.trim()) && !looksUnfinished(text);
}

/** Splits a long reply at paragraph, sentence or word boundaries. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while ([...rest].length > max) {
    const part = [...rest].slice(0, max).join("");
    const at = [part.lastIndexOf("\n\n"), part.lastIndexOf("\n"), part.search(/[.!?।][^.!?।]*$/) + 1, part.lastIndexOf(" ")].find((i) => i > part.length / 2) ?? part.length;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Any iterable of text, a promise or a plain string, as pieces. */
export async function* pieces(value: unknown): AsyncGenerator<string> {
  const v = await value;
  if (typeof v === "string") {
    yield v;
  } else if (v && typeof v === "object" && (Symbol.asyncIterator in v || Symbol.iterator in v)) {
    for await (const x of v as AsyncIterable<unknown>) {
      if (typeof x !== "string") throw new TypeError("The llm function must yield strings");
      yield x;
    }
  } else {
    throw new TypeError("The llm function must return a string or an async iterable of strings");
  }
}
