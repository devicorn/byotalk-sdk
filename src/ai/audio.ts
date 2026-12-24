// Audio plumbing: every provider delivers another rate, format and loudness; the caller hears one.

export const CALL_RATE = 48_000;
export const STT_RATE = 16_000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (CALL_RATE * FRAME_MS) / 1000;

export const dbfs = (rms: number) => (rms > 0 ? 20 * Math.log10(rms) : -120);
export function rms(x: ArrayLike<number>, scale = 1): number {
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += (x[i]! / scale) ** 2;
  return x.length ? Math.sqrt(sum / x.length) : 0;
}

export function encodeWav(pcm: Int16Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.length * 2);
  const v = new DataView(out.buffer);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  ascii(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i]!, true);
  return out;
}

const startsWith = (b: Uint8Array, s: string, at = 0) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/** Decodes WAV or raw 16-bit PCM while it arrives. Compressed audio is refused with a message that says what to do. */
export class AudioDecoder {
  private buf = new Uint8Array(0);
  private format: { read: (v: DataView, at: number) => number; bytes: number; channels: number } | null = null;
  private left = Infinity;
  sampleRate: number;

  constructor(rawRate: number) {
    this.sampleRate = rawRate;
  }

  push(bytes: Uint8Array, end = false): Float32Array {
    const joined = new Uint8Array(this.buf.length + bytes.length);
    joined.set(this.buf);
    joined.set(bytes, this.buf.length);
    this.buf = joined;
    if (!this.format && !this.detect(end)) return new Float32Array(0);
    const f = this.format!;
    const block = f.bytes * f.channels;
    const n = Math.floor(Math.min(this.buf.length, this.left) / block);
    const v = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let c = 0; c < f.channels; c++) sum += f.read(v, i * block + c * f.bytes);
      out[i] = sum / f.channels;
    }
    this.buf = this.buf.slice(n * block);
    this.left -= n * block;
    return out;
  }

  /** False: more bytes are needed. */
  private detect(end: boolean): boolean {
    const b = this.buf;
    if (b.length < 12) {
      if (!end || b.length === 0) return false;
      if (!startsWith(b, "RIFF")) this.format = { read: (v, at) => v.getInt16(at, true) / 32768, bytes: 2, channels: 1 };
      return this.format !== null;
    }
    if (!startsWith(b, "RIFF") || !startsWith(b, "WAVE", 8)) {
      const name =
        startsWith(b, "ID3") || (b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2)) ? "MP3"
        : startsWith(b, "OggS") ? "Ogg"
        : startsWith(b, "fLaC") ? "FLAC"
        : startsWith(b, "ftyp", 4) ? "MP4"
        : b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf ? "WebM"
        : startsWith(b, '{"') || startsWith(b, "<!") ? "text"
        : null;
      if (name) throw new Error(`The speech provider returned ${name}, not audio the agent can stream. Ask it for WAV or 16-bit PCM`);
      this.format = { read: (v, at) => v.getInt16(at, true) / 32768, bytes: 2, channels: 1 };
      return true;
    }
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 12;
    let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
    while (at + 8 <= b.length) {
      const size = v.getUint32(at + 4, true);
      const body = at + 8;
      if (startsWith(b, "data", at)) {
        if (!fmt) throw new Error("The speech provider returned a WAV file without a format");
        this.format = wavFormat(fmt);
        this.sampleRate = fmt.rate;
        // Streamed files carry 0 or a huge number here, because the length was not known.
        this.left = size === 0 || size >= 0x7fff_0000 ? Infinity : size;
        this.buf = b.slice(body);
        return true;
      }
      if (body + size > b.length) return false;
      if (startsWith(b, "fmt ", at)) {
        const tag = v.getUint16(body, true);
        fmt = { tag: tag === 0xfffe && size >= 26 ? v.getUint16(body + 24, true) : tag, channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
      }
      at = body + size + (size % 2);
    }
    return false;
  }
}

function wavFormat(f: { tag: number; channels: number; rate: number; bits: number }) {
  const base = { bytes: f.bits / 8, channels: f.channels };
  if (f.channels >= 1 && f.rate >= 8000 && f.rate <= 192_000) {
    if (f.tag === 1 && f.bits === 16) return { ...base, read: (v: DataView, at: number) => v.getInt16(at, true) / 32768 };
    if (f.tag === 1 && f.bits === 24) return { ...base, read: (v: DataView, at: number) => (v.getUint16(at, true) + v.getInt8(at + 2) * 65536) / 8388608 };
    if (f.tag === 1 && f.bits === 32) return { ...base, read: (v: DataView, at: number) => v.getInt32(at, true) / 2147483648 };
    if (f.tag === 3 && f.bits === 32) return { ...base, read: (v: DataView, at: number) => v.getFloat32(at, true) };
  }
  throw new Error(`The speech provider returned a WAV format the agent cannot read (type ${f.tag}, ${f.bits} bit, ${f.rate} Hz)`);
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const ZERO_CROSSINGS = 16;

/** Streaming windowed-sinc resampler. No clicks between pieces and no aliasing. */
export class Resampler {
  private readonly up: number;
  private readonly down: number;
  private readonly cutoff: number;
  private readonly half: number;
  private readonly kernels = new Map<number, Float32Array>();
  private buf: Float32Array;
  private pos: number;
  private phase = 0;

  constructor(
    readonly from: number,
    readonly to: number,
  ) {
    const g = gcd(from, to);
    this.up = to / g;
    this.down = from / g;
    this.cutoff = Math.min(1, to / from) * 0.94;
    this.half = Math.ceil(ZERO_CROSSINGS / this.cutoff);
    this.buf = new Float32Array(this.half);
    this.pos = this.half;
  }

  push(x: Float32Array): Float32Array {
    if (this.from === this.to) return x;
    const buf = new Float32Array(this.buf.length + x.length);
    buf.set(this.buf);
    buf.set(x, this.buf.length);
    const out = new Float32Array(Math.max(0, Math.ceil(((buf.length - this.pos) * this.up) / this.down) + 1));
    let n = 0;
    while (this.pos + this.half < buf.length) {
      const k = this.kernel(this.phase);
      const start = this.pos - this.half + 1;
      let sum = 0;
      for (let i = 0; i < k.length; i++) sum += buf[start + i]! * k[i]!;
      out[n++] = sum;
      this.phase += this.down;
      this.pos += Math.floor(this.phase / this.up);
      this.phase %= this.up;
    }
    const cut = Math.min(buf.length, Math.max(0, this.pos - this.half));
    this.buf = buf.slice(cut);
    this.pos -= cut;
    return out.subarray(0, n);
  }

  /** The end of the sound, which the filter still holds. */
  flush(): Float32Array {
    return this.from === this.to ? new Float32Array(0) : this.push(new Float32Array(this.half));
  }

  private kernel(phase: number): Float32Array {
    let k = this.kernels.get(phase);
    if (k) return k;
    k = new Float32Array(this.half * 2);
    let sum = 0;
    for (let i = 0; i < k.length; i++) {
      const t = i - this.half + 1 - phase / this.up;
      const a = Math.PI * this.cutoff * t;
      const window = 0.5 + 0.5 * Math.cos((Math.PI * t) / this.half);
      sum += k[i] = (Math.abs(a) < 1e-9 ? 1 : Math.sin(a) / a) * window;
    }
    for (let i = 0; i < k.length; i++) k[i]! /= sum;
    this.kernels.set(phase, k);
    return k;
  }
}

const TARGET_DB = -20;
const MAX_GAIN_DB = 24;
const VOICED_DB = -50;
const BLOCK = FRAME_SAMPLES;

/**
 * Brings every voice to the same loudness. One instance lives for a whole call, so sentences do not jump in volume.
 * Follows the average level of speech slowly and never lets a peak clip.
 */
export class Leveller {
  private power = 0;
  private weight = 0;
  private gain: number | null = null;

  /** Measures without producing sound, so the very first words already have the right level. */
  prime(x: Float32Array): void {
    for (let i = 0; i + BLOCK <= x.length; i += BLOCK) this.measure(x.subarray(i, i + BLOCK));
  }

  process(x: Float32Array): Float32Array {
    const out = new Float32Array(x.length);
    if (this.weight === 0) this.prime(x);
    for (let i = 0; i < x.length; i += BLOCK) {
      const block = x.subarray(i, i + BLOCK);
      this.measure(block);
      const level = this.weight ? 10 * Math.log10(this.power / this.weight) : TARGET_DB;
      const target = 10 ** (Math.max(-MAX_GAIN_DB, Math.min(MAX_GAIN_DB, TARGET_DB - level)) / 20);
      const from = this.gain ?? target;
      const to = from + (target - from) * 0.1;
      for (let j = 0; j < block.length; j++) out[i + j] = limit(block[j]! * (from + ((to - from) * j) / block.length));
      this.gain = to;
    }
    return out;
  }

  private measure(block: Float32Array): void {
    const r = rms(block);
    if (dbfs(r) < VOICED_DB) return;
    // Averages over about three seconds of speech.
    const keep = 1 - 1 / 150;
    this.power = this.power * keep + r * r;
    this.weight = this.weight * keep + 1;
  }
}

function limit(x: number): number {
  const a = Math.abs(x);
  if (a <= 0.7) return x;
  return Math.sign(x) * (0.7 + 0.29 * Math.tanh((a - 0.7) / 0.29));
}

export function toInt16(x: Float32Array): Int16Array {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(x[i]! * 32767)));
  return out;
}
export function toFloat(x: Int16Array): Float32Array {
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i]! / 32768;
  return out;
}

/** Cuts samples of any length into 20 ms frames. */
export class Framer {
  private rest = new Int16Array(0);

  push(x: Int16Array): Int16Array[] {
    const all = new Int16Array(this.rest.length + x.length);
    all.set(this.rest);
    all.set(x, this.rest.length);
    const out: Int16Array[] = [];
    let at = 0;
    for (; at + FRAME_SAMPLES <= all.length; at += FRAME_SAMPLES) out.push(all.slice(at, at + FRAME_SAMPLES));
    this.rest = all.slice(at);
    return out;
  }

  flush(): Int16Array[] {
    if (!this.rest.length) return [];
    const f = new Int16Array(FRAME_SAMPLES);
    f.set(this.rest);
    this.rest = new Int16Array(0);
    return [f];
  }
}

export function fade(frame: Int16Array, direction: "in" | "out"): Int16Array {
  const n = frame.length;
  return frame.map((s, i) => Math.round(s * (direction === "in" ? i / n : 1 - i / n)));
}
