// Runs code of providers, which may hang, ignore an abort signal, or fail.

/** Longest wait for the next text. A caller hears silence, so calls allow less thinking than chats. */
export const TEXT_TIMEOUT_MS = { chat: 180_000, voice: 15_000 } as const;
/** Longest wait for any sign of life from the model: text, thinking or a tool step. */
export const IDLE_TIMEOUT_MS = 45_000;
export const STT_TIMEOUT_MS = 10_000;
export const TTS_TIMEOUT_MS = 10_000;

/** The HTTP status of a failure: `status` (endpoints, most SDKs) or `statusCode` (Vercel AI SDK), on the error or its cause. */
export function statusOf(err: unknown): number | undefined {
  for (const e of [err, (err as { cause?: unknown } | null | undefined)?.cause]) {
    const { status, statusCode } = (e ?? {}) as { status?: unknown; statusCode?: unknown };
    if (typeof status === "number") return status;
    if (typeof statusCode === "number") return statusCode;
  }
  return undefined;
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`No answer within ${ms / 1000} seconds`);
    this.name = "TimeoutError";
  }
}

/** Settles as soon as `signal` aborts or `ms` pass, whatever the promise does. `busy` postpones the timeout. */
export function within<T>(promise: PromiseLike<T>, o: { signal?: AbortSignal; ms: number; busy?: () => boolean }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      done();
      reject(o.signal!.reason);
    };
    const arm = () => {
      timer = setTimeout(() => {
        if (o.busy?.()) return arm();
        done();
        reject(new TimeoutError(o.ms));
      }, o.ms);
    };
    arm();
    promise.then(
      (v) => (done(), resolve(v)),
      (e) => (done(), reject(e)),
    );
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort);
  });
}

/** Passes a stream on. Every piece must arrive within `ms`; the source is aborted when the reader stops. */
export async function* guard<T>(source: (signal: AbortSignal) => AsyncIterable<T>, o: { signal: AbortSignal; ms: number; busy?: () => boolean }): AsyncGenerator<T> {
  o.signal.throwIfAborted();
  const inner = new AbortController();
  const it = source(AbortSignal.any([o.signal, inner.signal]))[Symbol.asyncIterator]();
  try {
    for (;;) {
      const r = await within(it.next(), o);
      if (r.done) return;
      yield r.value;
    }
  } finally {
    inner.abort();
    void Promise.resolve(it.return?.()).catch(() => {});
  }
}
