import { beforeEach, describe, expect, it, jest } from "@jest/globals";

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

jest.unstable_mockModule("react", () => ({
  useRef: (value: unknown) => ({ current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => void) => fn(),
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
  close() {}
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
});
