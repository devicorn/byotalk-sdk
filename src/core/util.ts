import type { Unsubscribe } from "./types.js";

/**
 * UUIDv7 (time-ordered) for clientMsgId and idempotency keys. These ids only de-duplicate one sender's own
 * requests and are not secrets, so Math.random is enough where Web Crypto is missing (React Native's Hermes).
 */
export function uuidv7(now = Date.now()): string {
  const b = new Uint8Array(16);
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (typeof c?.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 6; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  let t = now;
  for (let i = 5; i >= 0; i--) {
    b[i] = t % 256;
    t = Math.floor(t / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Full-jitter exponential backoff (docs/08 §6): random(0, min(cap, base * 2^attempt)). */
export const backoffDelay = (attempt: number, base = 500, cap = 30_000, rand = Math.random) =>
  Math.floor(rand() * Math.min(cap, base * 2 ** attempt));

export function withTimeout<T>(p: Promise<T>, ms: number, error: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(error()), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** What fetch rejects with on abort (React Native has no DOMException). */
export const abortError = () => Object.assign(new Error("Aborted"), { name: "AbortError" });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => void;

/** Calls every listener. A listener that throws neither stops the others nor breaks the SDK loop. */
export function callAll(listeners: Iterable<Handler>, ...args: unknown[]) {
  for (const cb of [...listeners]) {
    try {
      cb(...args);
    } catch (err) {
      // Not thrown again: that would end a Node process or a React Native release app.
      console.error("[byotalk] A listener threw", err);
    }
  }
}

export class Emitter {
  private handlers = new Map<string, Set<Handler>>();

  on(event: string, cb: Handler): Unsubscribe {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  emit(event: string, ...args: unknown[]) {
    callAll(this.handlers.get(event) ?? [], ...args);
  }

  listenerCount(event: string) {
    return this.handlers.get(event)?.size ?? 0;
  }
}

/** Reads `exp` from a JWT without verifying (the server verifies). Dev tokens have no expiry. */
export function tokenExpiry(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Rejects at once when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const abort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort);
  });
}

/**
 * URL path with every interpolated value percent-encoded: an id like "c_1/../../members/u_2" taken from a deep
 * link stays one path segment instead of reaching another endpoint with the user's token.
 */
export function path(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  return strings.reduce((out, s, i) => {
    if (i >= values.length) return out + s;
    const v = String(values[i]);
    // "." and ".." survive encoding (and URL parsers read "%2e%2e" as ".." too): no id looks like that.
    if (v === "" || v === "." || v === "..") throw new TypeError(`Invalid id ${JSON.stringify(v)}`);
    return out + s + encodeURIComponent(v);
  }, "");
}
