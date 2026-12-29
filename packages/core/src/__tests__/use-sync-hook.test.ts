import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { UseSyncOptions } from "../use-sync.js";

/**
 * Runs the real hook. React and the CRDT are replaced by the smallest stand-ins
 * that behave the same for this purpose; the hook's socket handling is not.
 */

type Entry = [value: string, clock: number];

/** Last-write-wins map: enough of a CRDT to tell merging from replacing. */
class FakeDoc {
  data: Record<string, Entry> = {};
  set(key: string, value: string) {
    this.data[key] = [value, (this.data[key]?.[1] ?? 0) + 1];
  }
  get(key: string) {
    return this.data[key]?.[0];
  }
  keys() {
    return JSON.stringify(Object.keys(this.data));
  }
  save() {
    return new TextEncoder().encode(JSON.stringify(this.data));
  }
  merge(bytes: Uint8Array) {
    const other = FakeDoc.load(bytes).data;
    for (const [k, e] of Object.entries(other)) {
      if (!this.data[k] || e[1] > this.data[k][1]) this.data[k] = e;
    }
  }
  free() {}
  static load(bytes: Uint8Array) {
    const doc = new FakeDoc();
    doc.data = JSON.parse(new TextDecoder().decode(bytes));
    return doc;
  }
}

/** The hooks useSync needs, for one component at a time. */
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: () => void };
let slots: Slot[] = [];
let at = 0;
let effects: (() => void)[] = [];
const slot = (first: () => Slot) => (slots[at++] ??= first());
const changed = (s: Slot, deps: unknown[]) => !s.deps || deps.some((d, i) => d !== s.deps![i]);
jest.unstable_mockModule("react", () => ({
  useRef: (value: unknown) => slot(() => ({ value: { current: value } })).value,
  useState: () => {
    const s = slot(() => ({}));
    return [s.value, (value: unknown) => { s.value = value; }];
  },
  useCallback: (fn: unknown, deps: unknown[]) => {
    const s = slot(() => ({}));
    if (changed(s, deps)) Object.assign(s, { value: fn, deps });
    return s.value;
  },
  useEffect: (fn: () => () => void, deps: unknown[]) => {
    const s = slot(() => ({}));
    if (!changed(s, deps)) return;
    effects.push(() => { s.cleanup?.(); s.cleanup = fn(); });
    s.deps = deps;
  },
}));

type Args = [collection: string, id: string, options?: UseSyncOptions];
let last: Args;
/** Renders the component; `effects: false` stops before React would run them. */
function render(args: Args = last, { effects: run = true } = {}) {
  last = args;
  at = 0;
  const result = hook(...args);
  if (run) for (const effect of effects.splice(0)) effect();
  return result;
}
/** A new component. */
function useSync(...args: Args) {
  unmount();
  slots = [];
  return render(args);
}
function unmount() {
  for (const s of slots) s.cleanup?.();
}
/** What the component shows now. */
const shown = () => render()[0];
const status = () => render()[2];
const saved = () => render()[3];
jest.unstable_mockModule("../crdt-loader.js", () => ({
  createDoc: async () => new FakeDoc(),
  loadDoc: async (bytes: Uint8Array) => FakeDoc.load(bytes),
}));

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Uint8Array[] = [];
  onmessage!: (e: { data: ArrayBuffer | string }) => Promise<void>;
  constructor(readonly url: string) {
    FakeSocket.last = this;
    FakeSocket.all.push(this);
  }
  send(bytes: Uint8Array) {
    this.sent.push(bytes);
  }
  onclose!: (e: { code: number; reason: string }) => void;
  close() {}
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose({ code, reason: "" });
  }
  /** The server has this many messages in its file. */
  confirm(count: number) {
    return this.onmessage({ data: JSON.stringify({ saved: count }) });
  }
  /** Deliver the server's whole document. */
  receive(data: Record<string, Entry>) {
    this.readyState = FakeSocket.OPEN;
    return this.onmessage({ data: new Uint8Array(new TextEncoder().encode(JSON.stringify(data))).buffer });
  }
}

const { useSync: hook } = await import("../use-sync.js");
const tick = () => new Promise((r) => setTimeout(r, 0));
const options = { serverUrl: "ws://x/sync", onError: () => {} };
const text = (bytes: Uint8Array | undefined) => bytes && FakeDoc.load(bytes).get("text");

describe("useSync", () => {
  beforeEach(() => {
    (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  });

  it("shows what the server sends", async () => {
    useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    await FakeSocket.last.receive({ name: ["Asha", 1] });
    expect(shown()).toEqual({ name: "Asha" });
  });

  it("keeps a local write when a frame sent before it arrives", async () => {
    const [, update] = useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    await FakeSocket.last.receive({});
    update("mine", "1");
    await FakeSocket.last.receive({ theirs: ["1", 1] });
    expect(shown()).toEqual({ mine: "1", theirs: "1" });
  });

  it("keeps and sends a write made before the server answered", async () => {
    const [, update] = useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    update("early", "1");
    expect(FakeSocket.last.sent).toHaveLength(0);
    await FakeSocket.last.receive({ theirs: ["1", 1] });
    expect(shown()).toEqual({ early: "1", theirs: "1" });
    expect(FakeDoc.load(FakeSocket.last.sent[0]!).get("early")).toBe("1");
  });

  it("rolls back only what the server has not confirmed", async () => {
    const rolledBack: string[][] = [];
    const [, update] = useSync("c", "1", {
      serverUrl: "ws://x/sync",
      onRollback: (keys) => rolledBack.push(keys),
    });
    await tick();
    await FakeSocket.last.receive({});
    update("ok", "1");
    await FakeSocket.last.receive({ ok: ["1", 1] });
    update("bad", "1");
    await FakeSocket.last.onmessage({ data: new Uint8Array([0xff]).buffer });
    expect(rolledBack).toEqual([["bad"]]);
    expect(shown()).toEqual({ ok: "1" });
  });

  describe("saved", () => {
    it("is true once the server has every write in its file", async () => {
      const [, update, , first] = useSync("c", "1", options);
      expect(first).toBe(false);
      await tick();
      expect(FakeSocket.last.url).toBe("ws://x/sync/c/1?saved");
      await FakeSocket.last.receive({});
      expect(saved()).toBe(false);
      await FakeSocket.last.confirm(0);
      expect(saved()).toBe(true);
      update("text", "a");
      update("text", "ab");
      expect(saved()).toBe(false);
      await FakeSocket.last.confirm(1);
      expect(saved()).toBe(false);
      await FakeSocket.last.confirm(2);
      expect(saved()).toBe(true);
    });

    it("counts what was typed before the document came", async () => {
      const [, update] = useSync("c", "1", options);
      update("text", "early");
      await tick();
      await FakeSocket.last.receive({});
      await FakeSocket.last.confirm(0); // it left before the early write arrived
      expect(saved()).toBe(false);
      await FakeSocket.last.confirm(1);
      expect(saved()).toBe(true);
    });

    it("waits for the next connection when one ends without an answer", async () => {
      const [, update] = useSync("c", "1", options);
      await tick();
      const before = FakeSocket.last;
      await before.receive({});
      update("text", "a");
      before.drop();
      await before.confirm(1); // too late to count
      expect([status(), saved()]).toEqual(["offline", false]);
      update("text", "ab");
      await new Promise((r) => setTimeout(r, 600));
      const after = FakeSocket.last;
      expect(after).not.toBe(before);
      await after.receive({ text: ["a", 1] });
      expect(text(after.sent[0])).toBe("ab");
      expect(saved()).toBe(false);
      await after.confirm(1);
      expect([status(), saved()]).toEqual(["connected", true]);
    });

    it("is false again when the server comes back without the document", async () => {
      const [, update] = useSync("c", "1", options);
      await tick();
      await FakeSocket.last.receive({});
      update("text", "a");
      await FakeSocket.last.confirm(1);
      FakeSocket.last.drop();
      expect([status(), saved()]).toEqual(["offline", true]);
      await new Promise((r) => setTimeout(r, 600));
      await FakeSocket.last.receive({});
      expect([status(), saved()]).toEqual(["connected", false]);
    });

    it("stays false with a server that never says so", async () => {
      const [, update] = useSync("c", "1", options);
      await tick();
      await FakeSocket.last.receive({});
      update("text", "a");
      await FakeSocket.last.receive({ text: ["a", 1] });
      expect(saved()).toBe(false);
    });
  });

  describe("writes made before the document has arrived", () => {
    it("shows them at once, from the first render on, and sends them", async () => {
      unmount();
      slots = [];
      const [, update] = render(["c", "1", options], { effects: false });
      update("text", "a"); // a child's effect runs before this one's
      for (const effect of effects.splice(0)) effect();
      update("text", "ab");
      expect(shown()).toEqual({ text: "ab" });
      await tick();
      update("text", "abc");
      expect(shown()).toEqual({ text: "abc" });
      expect(status()).toBe("connecting");
      await FakeSocket.last.receive({});
      expect(shown()).toEqual({ text: "abc" });
      expect(text(FakeSocket.last.sent[0])).toBe("abc");
      expect(status()).toBe("connected");
    });

    it("doesn't put them over text that was already there", async () => {
      const lost: string[][] = [];
      const [, update] = useSync("c", "1", { ...options, onRollback: (keys) => lost.push(keys) });
      update("text", "x");
      update("empty", "y");
      update("new", "z");
      await tick();
      await FakeSocket.last.receive({ text: ["five pages", 9], empty: ["", 2] });
      expect(shown()).toEqual({ text: "five pages", empty: "y", new: "z" });
      expect(lost).toEqual([["text"]]);
      expect(text(FakeSocket.last.sent[0])).toBe("five pages");
      update("text", "five pages!"); // and typing on works
      expect(text(FakeSocket.last.sent.at(-1))).toBe("five pages!");
    });

    it("says so when the server refuses", async () => {
      const lost: string[][] = [];
      const errors: string[] = [];
      const [, update] = useSync("c", "1", { ...options, onRollback: (k) => lost.push(k), onError: (e) => errors.push(e.message) });
      update("text", "x");
      await tick();
      FakeSocket.last.onclose({ code: 4401, reason: "Sign in first" });
      expect([shown(), status(), lost]).toEqual([{}, "refused", [["text"]]]);
      expect(errors).toEqual(["[blazefw] sync refused ws://x/sync/c/1: Sign in first (4401)"]);
      update("text", "y");
      expect(shown()).toEqual({});
    });
  });

  describe("when the component asks for another document", () => {
    it("never shows or writes one document's text in the other", async () => {
      const [, updateRed] = useSync("rooms", "red", options);
      await tick();
      const red = FakeSocket.last;
      await red.receive({ text: ["red plan", 1] });
      expect(shown()).toEqual({ text: "red plan" });

      const [state, update, status] = render(["rooms", "blue", options]);
      expect([state, status]).toEqual([{}, "connecting"]);
      await tick();
      const blue = FakeSocket.last;
      expect(blue.url).toBe("ws://x/sync/rooms/blue?saved");
      updateRed("text", "red plan!"); // a debounced save, or an old render
      await red.receive({ text: ["late red frame", 5] });
      expect(shown()).toEqual({});
      expect(update).not.toBe(updateRed);
      await blue.receive({ text: ["blue text", 1] });
      expect(shown()).toEqual({ text: "blue text" });
      expect([...red.sent, ...blue.sent]).toEqual([]);
    });

    it("starts afresh when it comes back", async () => {
      useSync("rooms", "red", options);
      await tick();
      await FakeSocket.last.receive({ text: ["old", 1] });
      render(["rooms", "blue", options]);
      expect(render(["rooms", "red", options])[0]).toEqual({});
      await tick();
      expect(shown()).toEqual({});
      await FakeSocket.last.receive({ text: ["new", 2] });
      expect(shown()).toEqual({ text: "new" });
    });

    it("keeps `update` the same function while the document is the same", () => {
      const [, first] = useSync("rooms", "red", options);
      expect(render()[1]).toBe(first);
    });
  });

  it("handles frames in the order they came", async () => {
    const [, update] = useSync("c", "1", options);
    await tick();
    await FakeSocket.last.receive({ text: ["ok", 1] });
    update("text", "refused");
    // The rejection and the server's own version arrive together.
    void FakeSocket.last.onmessage({ data: new Uint8Array([0xff]).buffer });
    await FakeSocket.last.receive({ text: ["theirs", 5] });
    expect(shown()).toEqual({ text: "theirs" });
  });

  it("gives up a write that is too big to send", async () => {
    const lost: string[][] = [];
    const [, update] = useSync("c", "1", { ...options, onRollback: (k) => lost.push(k) });
    await tick();
    await FakeSocket.last.receive({ text: ["ok", 1] });
    update("text", "huge");
    FakeSocket.last.drop(1009);
    await tick();
    expect([shown(), lost, status()]).toEqual([{ text: "ok" }, [["text"]], "offline"]);
  });

  describe("after a dropped connection", () => {
    /** Runs the pending reconnect timer, whatever its delay. */
    let reconnect: () => void;
    let delays: number[];
    const realSetTimeout = globalThis.setTimeout;
    beforeEach(() => {
      delays = [];
      reconnect = () => { throw new Error("no reconnect planned"); };
      jest.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => {
        if (ms < 100) return realSetTimeout(fn, ms);
        delays.push(ms);
        reconnect = fn;
        return 0;
      }) as typeof setTimeout);
    });
    afterEach(() => { jest.restoreAllMocks(); });

    it("connects again and sends what was written meanwhile", async () => {
      const [, update] = useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      await FakeSocket.last.receive({ a: ["1", 1] });
      const first = FakeSocket.last;
      first.drop();
      update("offline", "1");
      expect(first.sent).toHaveLength(0);
      reconnect();
      expect(FakeSocket.last).not.toBe(first);
      await FakeSocket.last.receive({ a: ["2", 2] });
      expect(shown()).toEqual({ a: "2", offline: "1" });
      expect(FakeDoc.load(FakeSocket.last.sent[0]!).get("offline")).toBe("1");
    });

    it("gives a restarted server its document back", async () => {
      useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      await FakeSocket.last.receive({ a: ["1", 1] });
      FakeSocket.last.drop();
      reconnect();
      await FakeSocket.last.receive({});
      expect(shown()).toEqual({ a: "1" });
      expect(FakeDoc.load(FakeSocket.last.sent[0]!).get("a")).toBe("1");
    });

    it("sends nothing when the server is up to date", async () => {
      useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      await FakeSocket.last.receive({ a: ["1", 1] });
      FakeSocket.last.drop();
      reconnect();
      await FakeSocket.last.receive({ a: ["1", 1], b: ["1", 1] });
      expect(FakeSocket.last.sent).toHaveLength(0);
    });

    it("waits longer each time, up to 10 s, and starts over once connected", async () => {
      useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      for (let i = 0; i < 8; i++) {
        FakeSocket.last.drop();
        reconnect();
      }
      expect(delays[0]).toBeLessThanOrEqual(500);
      expect(delays[7]).toBeGreaterThanOrEqual(5_000);
      expect(Math.max(...delays)).toBeLessThanOrEqual(10_000);
      await FakeSocket.last.receive({});
      FakeSocket.last.drop();
      expect(delays.at(-1)).toBeLessThanOrEqual(500);
    });

    it("stops when the server refuses the address, or the component is gone", async () => {
      useSync("c", "1", options);
      await tick();
      FakeSocket.last.drop(4404);
      expect(delays).toHaveLength(0);

      useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      const socket = FakeSocket.last;
      unmount();
      socket.drop();
      expect(delays).toHaveLength(0);
    });
  });
});
