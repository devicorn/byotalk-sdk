import type { Chat, Message } from "../core/index.js";

/** Messages are kept for this many conversations; the ones not opened for the longest time go first. */
const MAX_CONVERSATIONS = 50;

const stores = new WeakMap<Chat, History>();

/** One per chat: all hooks of an app share the list of saved conversations. */
export function historyOf(chat: Chat): History {
  let h = stores.get(chat);
  if (!h) stores.set(chat, (h = new History(chat)));
  return h;
}

/** Keeps the newest messages of conversations on the device, in the persistence adapter of the chat. */
export class History {
  /** All reads and writes run one after the other. */
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly chat: Chat) {
    // Sign-out: nothing may be written after clearLocalData() has deleted everything. The next connect() starts again.
    chat.cleaners.add(() => {
      this.stopped = true;
      return this.queue;
    });
    chat.on("connection", (state) => {
      if (state === "connecting") this.stopped = false;
    });
  }

  load(cid: string): Promise<Message[]> {
    if (!this.chat.userId) return Promise.resolve([]);
    const key = this.chat.key(`history:${cid}`);
    return this.run([], async () => {
      const list = parseList(await this.chat.persistence.get(key)) as (Message | null)[];
      return list.filter((m): m is Message => typeof m?.id === "string" && typeof m.seq === "number");
    });
  }

  save(cid: string, messages: readonly Message[]): Promise<void> {
    if (!this.chat.userId) return Promise.resolve();
    const index = this.chat.key("history");
    const prefix = this.chat.key("history:");
    const value = JSON.stringify(messages);
    return this.run(undefined, async () => {
      const ids = (await this.ids(index)).filter((id) => id !== cid);
      ids.push(cid);
      const old = ids.splice(0, Math.max(0, ids.length - MAX_CONVERSATIONS));
      if (this.stopped) return;
      for (const id of old) await this.chat.persistence.delete(prefix + id);
      // The list first: sign-out finds the messages through it.
      await this.chat.persistence.set(index, JSON.stringify(ids));
      if (this.stopped) return;
      await this.chat.persistence.set(prefix + cid, value);
    });
  }

  drop(cid: string): Promise<void> {
    if (!this.chat.userId) return Promise.resolve();
    const index = this.chat.key("history");
    const key = this.chat.key(`history:${cid}`);
    return this.run(undefined, async () => {
      const ids = await this.ids(index);
      if (!ids.includes(cid)) return;
      await this.chat.persistence.delete(key);
      if (this.stopped) return;
      await this.chat.persistence.set(index, JSON.stringify(ids.filter((id) => id !== cid)));
    });
  }

  private async ids(index: string): Promise<string[]> {
    return parseList(await this.chat.persistence.get(index)).filter((id): id is string => typeof id === "string");
  }

  /** Storage that fails only means that nothing is shown offline: never an error for the app. */
  private run<T>(fallback: T, job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => (this.stopped ? fallback : job())).catch(() => fallback);
    this.queue = result.then(() => undefined);
    return result;
  }
}

function parseList(raw: string | null): unknown[] {
  try {
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
