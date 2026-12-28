/**
 * One synced document, from the moment a component asks for it until it goes
 * away or asks for another. Everything a document has lives in its session, so
 * nothing of one document can end up in the next.
 */

import type { CrdtDoc } from "@blazefw/crdt";
import { createDoc, loadDoc } from "./crdt-loader.js";

/**
 * Rejection frame sent by the server when it does not accept a client delta.
 * A single byte with value 0xFF.
 */
export const REJECTION_FRAME = 0xff;

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10_000;

export type SyncState = Record<string, string>;

/**
 * - `connecting`: on its way to the document, which hasn't arrived yet
 * - `connected`: in step with the server
 * - `offline`: no connection, and trying again. Writes are kept and sent later
 * - `refused`: the server said no. Writes are not kept
 */
export type SyncStatus = "connecting" | "connected" | "offline" | "refused";

export interface SessionEvents {
  onChange(state: SyncState, status: SyncStatus, saved: boolean): void;
  onRollback(keys: string[]): void;
  /** `true` when the app has a handler for it. */
  onError(err: Error): boolean;
  onClose(event: CloseEvent): void;
}

/** Read all root keys from a CrdtDoc into a plain object. */
function docToState(doc: CrdtDoc): SyncState {
  const keys: string[] = JSON.parse(doc.keys());
  const state: SyncState = {};
  for (const key of keys) {
    const value = doc.get(key);
    if (value !== undefined) state[key] = value;
  }
  return state;
}

const isRejectionFrame = (bytes: Uint8Array) => bytes.length === 1 && bytes[0] === REJECTION_FRAME;

interface Connection {
  socket: WebSocket;
  /** The server's document has arrived on this connection. */
  greeted: boolean;
  /** Messages sent on it. The server says how many of them are saved. */
  sent: number;
}

export class SyncSession {
  private status: SyncStatus = "connecting";
  /** `undefined` until the server has sent its document for the first time. */
  private doc?: CrdtDoc;
  /** Writes made before that. */
  private early = new Map<string, string>();
  /**
   * The server's last document. On rejection the local one goes back to this,
   * without the writes made since.
   */
  private confirmed?: Uint8Array;
  /** Keys written since then. */
  private pending = new Set<string>();
  /** The server has said that every write made here is in its file. */
  private saved = false;

  private connection?: Connection;
  private closed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private delay = RECONNECT_MIN_MS;
  /** Frames are handled one after the other, although loading one takes a moment. */
  private work: Promise<void> = Promise.resolve();

  constructor(
    private readonly url: string,
    private readonly events: SessionEvents,
  ) {
    void this.start();
  }

  update(key: string, value: string): void {
    if (this.closed || this.status === "refused") return;
    this.saved = false;
    if (!this.doc) {
      this.early.set(key, value);
      return this.changed();
    }
    this.doc.set(key, value);
    this.pending.add(key);
    this.changed();
    // Before the greeting there is no need: what the server lacks is sent then.
    if (this.connection?.greeted) this.send(this.connection, this.doc);
  }

  private send(connection: Connection, doc: CrdtDoc): void {
    // Counted even when it's too late: this connection can't confirm it then.
    connection.sent++;
    this.saved = false;
    if (connection.socket.readyState === WebSocket.OPEN) connection.socket.send(doc.save());
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.connection?.socket.close();
    // Not while a frame is being merged into it.
    void this.work.then(() => {
      this.doc?.free();
      this.doc = undefined;
    });
  }

  // ---------------------------------------------------------------------------

  private changed(status: SyncStatus = this.status): void {
    this.status = status;
    if (this.closed) return;
    const state = this.doc ? docToState(this.doc) : Object.fromEntries(this.early);
    this.events.onChange(state, status, this.saved);
  }

  private async start(): Promise<void> {
    try {
      // Loads the engine, which the first frame needs.
      (await createDoc()).free();
    } catch (cause) {
      if (this.closed) return;
      this.events.onError(cause as Error);
      this.changed("offline");
      return this.tryAgain(() => void this.start());
    }
    if (!this.closed) this.connect();
  }

  private tryAgain(what: () => void): void {
    // Not all at the same moment, or a restarted server gets a stampede.
    this.retry = setTimeout(what, this.delay * (0.5 + Math.random() / 2));
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }

  // Runs again after a drop. The local doc lives on, with any unsent writes.
  private connect(): void {
    // `saved` asks the server to say when a write is in its file. One from
    // before it could do that ignores the question.
    const socket = new WebSocket(`${this.url}?saved`);
    const connection: Connection = { socket, greeted: false, sent: 0 };
    this.connection = connection;
    socket.binaryType = "arraybuffer";

    const next = (task: () => Promise<void>) =>
      (this.work = this.work.then(async () => {
        if (this.closed) return;
        try {
          await task();
        } catch (cause) {
          this.events.onError(cause as Error);
        }
      }));

    socket.onmessage = (event: MessageEvent) => {
      if (this.closed) return;
      if (typeof event.data === "string") return next(async () => this.confirm(event.data, connection));
      if (!(event.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(event.data);
      return next(() => (isRejectionFrame(bytes) ? this.rollBack() : this.receive(bytes, connection)));
    };

    socket.onerror = () => {
      if (!this.closed) this.events.onError(new Error(`WebSocket error on ${this.url}`));
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.closed) return;
      this.events.onClose(event);
      if (event.code >= 4000) return this.refused(event);
      this.changed("offline");
      // 1009: the last write was too big to even look at. Sending it again
      // after every reconnect would go on for ever.
      if (event.code === 1009) void next(() => this.rollBack());
      this.tryAgain(() => this.connect());
    };
  }

  private refused({ code, reason }: CloseEvent): void {
    const lost = [...this.early.keys()];
    this.early.clear();
    this.saved = false;
    this.changed("refused");
    if (lost.length > 0) this.events.onRollback(lost);
    const message = `[blazefw] sync refused ${this.url}: ${reason || "no reason given"} (${code})`;
    if (!this.events.onError(new Error(message))) console.error(message);
  }

  /** `{"saved":2}`: the server has the first two messages of this connection in its file. */
  private confirm(text: string, connection: Connection): void {
    const { saved } = JSON.parse(text) as { saved?: unknown };
    if (this.saved || !connection.greeted || saved !== connection.sent) return;
    if (connection !== this.connection || this.status !== "connected") return;
    this.saved = true;
    this.changed();
  }

  /** The server's whole document. No bytes at all means an empty one. */
  private async receive(bytes: Uint8Array, connection: Connection): Promise<void> {
    const server = bytes.length > 0 ? await loadDoc(bytes) : await createDoc();
    if (this.closed) return server.free();
    try {
      const lost = this.doc ? [] : await this.open(server);
      if (this.closed) return;
      const doc = this.doc!;
      for (const key of [...this.pending]) {
        if (server.get(key) === doc.get(key)) this.pending.delete(key);
      }
      // Always merge. Replacing the local doc would drop writes the server
      // hadn't seen when it sent this frame, and it never echoes them back.
      if (bytes.length > 0) {
        doc.merge(bytes);
        this.confirmed = bytes;
      }
      const first = !connection.greeted;
      connection.greeted = true;
      this.delay = RECONNECT_MIN_MS;

      // Send what this server hasn't seen: writes made while there was no
      // connection, or everything if it restarted with an empty document.
      const { socket } = connection;
      const state = docToState(doc);
      if (
        first &&
        socket.readyState === WebSocket.OPEN &&
        Object.keys(state).some((key) => server.get(key) !== state[key])
      ) {
        this.send(connection, doc);
      }
      // It may have closed while this frame was waiting its turn.
      this.changed(socket.readyState === WebSocket.OPEN ? "connected" : this.status);
      if (lost.length > 0) this.events.onRollback(lost);
    } finally {
      server.free();
    }
  }

  /**
   * The first document from the server, with the early writes on top. Returns
   * the keys of those that were dropped: where the document already has text
   * that the page couldn't show yet, that text stays.
   */
  private async open(server: CrdtDoc): Promise<string[]> {
    const doc = await createDoc();
    if (this.closed) {
      doc.free();
      return [];
    }
    const bytes = server.save();
    doc.merge(bytes);
    this.confirmed = bytes;
    const lost: string[] = [];
    for (const [key, value] of this.early) {
      const existing = server.get(key);
      if (existing === value) continue;
      if (existing) {
        lost.push(key);
        continue;
      }
      doc.set(key, value);
      this.pending.add(key);
    }
    this.early.clear();
    this.doc = doc;
    return lost;
  }

  private async rollBack(): Promise<void> {
    if (!this.confirmed || !this.doc) return;
    const doc = await loadDoc(this.confirmed);
    if (this.closed) return doc.free();
    const rejected = [...this.pending];
    this.pending.clear();
    this.doc.free();
    this.doc = doc;
    this.changed();
    if (rejected.length > 0) this.events.onRollback(rejected);
  }
}
