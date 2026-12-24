import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { UnreadTracker, formatBadge, sanitizePreview } from "../../src/core/unread.js";

interface Step {
  op: string;
  [k: string]: unknown;
}
interface Case {
  name: string;
  me: string;
  repeat?: { op: string; cid: string; sender: string; from: number; to: number };
  steps: Step[];
  expect: {
    total: number;
    totalUnmuted: number;
    capped: boolean;
    byConversation: Record<string, { count: number; lastSeq: number; lastReadSeq: number }>;
    latestSeq: number | null;
    latestConversation?: string;
    latestText?: string;
    latestTextCodePoints?: number;
    syncRequests: number;
  };
}

const vectors = JSON.parse(readFileSync(new URL("../vectors/unread.json", import.meta.url), "utf8")) as {
  preview: "full";
  cases: Case[];
};

function run(c: Case) {
  let syncRequests = 0;
  const t = new UnreadTracker({
    me: () => c.me,
    requestSync: () => {
      syncRequests++;
    },
    schedule: (fn) => fn(),
    preview: vectors.preview,
  });
  const steps: Step[] = [...c.steps];
  if (c.repeat) {
    for (let s = c.repeat.from; s <= c.repeat.to; s++) {
      steps.push({ op: "message", cid: c.repeat.cid, id: `m${s}`, seq: s, sender: c.repeat.sender });
    }
  }
  for (const s of steps) {
    switch (s.op) {
      case "message": {
        const text = s.textRepeat
          ? (s.textRepeat as { unit: string; times: number }).unit.repeat((s.textRepeat as { times: number }).times)
          : (s.text as string | undefined);
        t.message({ conversationId: s.cid as string, id: s.id as string, seq: s.seq as number, senderId: s.sender as string, text });
        break;
      }
      case "syncRow":
        t.syncRow({ id: s.id as string, lastSeq: s.lastSeq as number, unreadCount: s.unreadCount as number });
        break;
      case "fullReload":
        t.fullReload(s.rows as never);
        break;
      case "ownRead":
        t.ownRead(s.cid as string, s.seq as number);
        break;
      case "deleted":
        t.deleted(s.cid as string, s.seq as number);
        break;
      case "removed":
        t.removed(s.cid as string);
        break;
      case "muted":
        t.muted(s.cid as string, s.muted as boolean);
        break;
      default:
        throw new Error(`unknown op ${s.op}`);
    }
  }
  return { state: t.get(), syncRequests };
}

describe("unread vectors", () => {
  for (const c of vectors.cases) {
    it(c.name, () => {
      const { state, syncRequests } = run(c);
      const e = c.expect;
      expect(state.total).toBe(e.total);
      expect(state.totalUnmuted).toBe(e.totalUnmuted);
      expect(state.capped).toBe(e.capped);
      expect(syncRequests).toBe(e.syncRequests);
      expect(state.latest?.seq ?? null).toBe(e.latestSeq);
      if (e.latestConversation) expect(state.latest?.conversationId).toBe(e.latestConversation);
      if (e.latestText !== undefined) expect(state.latest?.text).toBe(e.latestText);
      if (e.latestTextCodePoints !== undefined) expect(Array.from(state.latest?.text ?? "").length).toBe(e.latestTextCodePoints);
      for (const [cid, want] of Object.entries(e.byConversation)) {
        const got = state.byConversation[cid];
        if (!got) throw new Error(`missing ${cid}`);
        expect({ count: got.count, lastSeq: got.lastSeq, lastReadSeq: got.lastReadSeq }).toEqual(want);
      }
    });
  }
});

describe("formatBadge", () => {
  it("formats", () => {
    expect(formatBadge(0)).toBe("");
    expect(formatBadge(-3)).toBe("");
    expect(formatBadge(NaN)).toBe("");
    expect(formatBadge(3)).toBe("3");
    expect(formatBadge(9)).toBe("9");
    expect(formatBadge(10)).toBe("9+");
    expect(formatBadge(99, 99)).toBe("99");
    expect(formatBadge(100, 99)).toBe("99+");
  });
});

describe("sanitizePreview", () => {
  it("strips control and bidi, collapses space", () => {
    expect(sanitizePreview("a‮b\n\nc\u0007")).toBe("ab c");
  });
});

describe("tracker extras", () => {
  const mk = (preview: "full" | "sender" | "none" = "sender") =>
    new UnreadTracker({ me: () => "me", schedule: (fn) => fn(), preview });
  it("preview modes", () => {
    const m = { conversationId: "c", id: "m", seq: 1, senderId: "bob", text: "secret" };
    const a = mk("sender");
    a.message(m);
    expect(a.get().latest).toMatchObject({ senderId: "bob", text: null });
    const b = mk("none");
    b.message(m);
    expect(b.get().latest).toMatchObject({ senderId: null, text: null });
  });
  it("snapshot round trip is stale and drops preview by default", () => {
    const a = mk("full");
    a.message({ conversationId: "c", id: "m", seq: 1, senderId: "bob", text: "x" });
    const b = mk("full");
    b.fromSnapshot(a.toSnapshot());
    expect(b.get().total).toBe(1);
    expect(b.get().stale).toBe(true);
    expect(b.get().latest).toBeNull();
  });
  it("notifies once per burst with changed ids", async () => {
    const t = new UnreadTracker({ me: () => "me" });
    const seen: string[][] = [];
    t.subscribe((_s, ch) => seen.push(ch));
    t.message({ conversationId: "a", id: "1", seq: 1, senderId: "x" });
    t.message({ conversationId: "b", id: "1", seq: 1, senderId: "x" });
    await Promise.resolve();
    expect(seen).toEqual([["a", "b"]]);
  });
  it("get() is stable until a change", () => {
    const t = mk();
    expect(t.get()).toBe(t.get());
  });
});
