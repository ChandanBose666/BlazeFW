import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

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

let state: { state?: Record<string, string> };
let unmount: () => void;

jest.unstable_mockModule("react", () => ({
  useRef: (value: unknown) => ({ current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => () => void) => { unmount = fn(); },
  useReducer: (reducer: (s: unknown, a: unknown) => typeof state, initial: typeof state) => {
    state = initial;
    return [initial, (action: unknown) => { state = reducer(state, action); }];
  },
}));
jest.unstable_mockModule("../crdt-loader.js", () => ({
  createDoc: async () => new FakeDoc(),
  loadDoc: async (bytes: Uint8Array) => FakeDoc.load(bytes),
}));

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  sent: Uint8Array[] = [];
  onmessage!: (e: { data: ArrayBuffer }) => Promise<void>;
  constructor() {
    FakeSocket.last = this;
  }
  send(bytes: Uint8Array) {
    this.sent.push(bytes);
  }
  onclose!: (e: { code: number }) => void;
  close() {}
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose({ code });
  }
  /** Deliver the server's whole document. */
  receive(data: Record<string, Entry>) {
    this.readyState = FakeSocket.OPEN;
    return this.onmessage({ data: new Uint8Array(new TextEncoder().encode(JSON.stringify(data))).buffer });
  }
}

const { useSync } = await import("../use-sync.js");
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("useSync", () => {
  beforeEach(() => {
    (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  });

  it("shows what the server sends", async () => {
    useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    await FakeSocket.last.receive({ name: ["Asha", 1] });
    expect(state.state).toEqual({ name: "Asha" });
  });

  it("keeps a local write when a frame sent before it arrives", async () => {
    const [, update] = useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    await FakeSocket.last.receive({});
    update("mine", "1");
    await FakeSocket.last.receive({ theirs: ["1", 1] });
    expect(state.state).toEqual({ mine: "1", theirs: "1" });
  });

  it("keeps and sends a write made before the server answered", async () => {
    const [, update] = useSync("c", "1", { serverUrl: "ws://x/sync" });
    await tick();
    update("early", "1");
    expect(FakeSocket.last.sent).toHaveLength(0);
    await FakeSocket.last.receive({ theirs: ["1", 1] });
    expect(state.state).toEqual({ early: "1", theirs: "1" });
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
    expect(state.state).toEqual({ ok: "1" });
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
      expect(state.state).toEqual({ a: "2", offline: "1" });
      expect(FakeDoc.load(FakeSocket.last.sent[0]!).get("offline")).toBe("1");
    });

    it("gives a restarted server its document back", async () => {
      useSync("c", "1", { serverUrl: "ws://x/sync" });
      await tick();
      await FakeSocket.last.receive({ a: ["1", 1] });
      FakeSocket.last.drop();
      reconnect();
      await FakeSocket.last.receive({});
      expect(state.state).toEqual({ a: "1" });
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
      useSync("c", "1", { serverUrl: "ws://x/sync" });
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
