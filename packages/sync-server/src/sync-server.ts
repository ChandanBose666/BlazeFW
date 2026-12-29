/**
 * BlazeSyncServer — WebSocket binary transport for Zero-Fetch Sync.
 *
 * Protocol:
 *  - Clients connect to  ws://<host>:<port>/sync/<collection>/<id>
 *  - On connect:   `before` decides; then the server sends the full current
 *                   document as a binary frame
 *  - On binary msg: server merges the delta, then broadcasts updated bytes
 *                   to all *other* clients watching the same document
 *  - Saved:        a client that added ?saved to the address gets a text frame
 *                   {"saved":n} once its first n messages are in the file
 *  - On close:     client is removed from its room. With nobody left, the document
 *                   leaves memory, and stays in the file if there is one
 *
 * Each (collection, id) pair forms an independent "room" with its own
 * Automerge document and set of connected peers.
 *
 * Close codes: 4000 + an HTTP status when the server refuses someone (the
 * client stops trying), 1011 and 1013 when it may work later.
 */

import type { IncomingMessage, Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  isRefused,
  originAllowed,
  readOrigins,
  Refused,
  toWebRequest,
  type Before,
  type SyncAccess,
} from "./access.js";
import { defaultStore, FileStore, type Report } from "./file-store.js";
import { TooLarge } from "./measure.js";
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  DocumentStore,
  type DocumentStoreLimits,
  type SyncStore,
} from "./document-store.js";

/**
 * Rejection frame — a single byte 0xFF sent back to the originating client
 * when the server does not accept its delta (malformed bytes, no write access,
 * over a limit). The client's useSync hook rolls back its pending writes, and
 * the current document follows in the next frame.
 */
export const REJECTION_FRAME = new Uint8Array([0xff]);

/** Someone may have to wait for `before` this long. */
const BEFORE_TIMEOUT_MS = 10_000;
/** How long a refused client gets to close its side. */
const CLOSE_TIMEOUT_MS = 2_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BaseOptions extends DocumentStoreLimits {
  /** TCP port to listen on. Default: 3001 */
  port?: number;
  /** Address to listen on, such as "localhost". Default: every address of this machine. */
  host?: string;
  /**
   * Optional existing HTTP server to attach to.
   * When provided, `port` and `host` are ignored.
   */
  server?: HttpServer;
  /**
   * URL path prefix for sync connections. Default: "/sync"
   * Clients connect to  <prefix>/<collection>/<id>
   */
  pathPrefix?: string;
  /**
   * Addresses of the pages that may connect, such as "https://example.com".
   * Default: pages from the same host name as this server.
   */
  origins?: readonly string[];
  /** Ask `before` again this often for everyone who is connected. Default: 60 */
  recheckSeconds?: number;
  /** Connections at the same time. More are told to try later. Default: 10,000 */
  maxConnections?: number;
  /**
   * The file that keeps documents, so that they are there after everyone has left
   * and after a restart. Its folder has to exist. One server per file.
   * `false` keeps none: a document is gone when the last person leaves.
   * Default: "sync-data/sync.db" where the server was started
   */
  file?: string | URL | false;
  /** What all documents in the file may take. A change that needs more is rejected. Default: 1 GB */
  maxFileBytes?: number;
  /** Your own place for documents, instead of `file`. */
  store?: SyncStore;
  /**
   * Called when something goes wrong on a connection.
   * Does not close the server. Without it, errors go to the console.
   */
  onError?: (err: Error, collection: string, id: string) => void;
}

export type BlazeSyncServerOptions = BaseOptions &
  (
    | {
        /**
         * Runs before anyone gets a document. Return "read" or "write", or
         * throw `Refused`. Anything else refuses as well.
         */
        before: Before;
        public?: false;
      }
    | {
        /** No check: whoever can reach this server may read and change every document. */
        public: true;
        before?: undefined;
      }
  );

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface Peer {
  ws: WebSocket;
  request: Request;
  collection: string;
  id: string;
  access: SyncAccess;
  recheck?: ReturnType<typeof setTimeout>;
  /** A document is on its way to this client. */
  sending: boolean;
  /** It changed again since. */
  stale: boolean;
  /** It asked to hear when its messages are saved. */
  wantsSaved: boolean;
  /** Messages from this client. */
  received: number;
  /** How many of them it knows to be saved. */
  confirmed: number;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class BlazeSyncServer {
  private wss: WebSocketServer;
  private store: SyncStore;
  private rooms = new Map<string, Set<Peer>>();
  private pathPrefix: string;
  private before: Before;
  private origins?: ReadonlySet<string>;
  private recheckMs: number;
  private maxConnections: number;
  private onError?: BaseOptions["onError"];

  /**
   * Resolves once the underlying WebSocketServer is bound and listening.
   * Await this in tests or startup code before connecting clients.
   */
  readonly ready: Promise<void>;

  constructor(options: BlazeSyncServerOptions) {
    const { port = 3001, host, server, pathPrefix = "/sync", onError } = options ?? {};
    const { before, public: isPublic } = options ?? {};

    if (before !== undefined && typeof before !== "function") {
      throw new TypeError("[blazefw] sync: `before` must be a function");
    }
    if (Boolean(before) === (isPublic === true)) {
      throw new TypeError(
        before
          ? "[blazefw] sync: `public: true` lets everyone in, so `before` would never run. Keep one of them."
          : "[blazefw] sync: say who may use the documents. Pass `before({ request, collection, id })`, " +
            'which returns "read" or "write" or throws Refused, or `public: true` to let everyone ' +
            "who can reach this server read and change all of them.",
      );
    }
    this.before = before ?? (() => "write");
    this.origins = options.origins && readOrigins(options.origins);
    this.recheckMs = (options.recheckSeconds ?? 60) * 1000;
    if (!(this.recheckMs > 0)) throw new TypeError("[blazefw] sync: recheckSeconds must be more than 0");
    this.maxConnections = options.maxConnections ?? 10_000;
    this.pathPrefix = pathPrefix.replace(/\/$/, "");
    this.onError = onError;
    this.store = this.openStore(options);

    // What is only a little too big gets a rejection frame, which a client can
    // recover from. Past this the connection ends.
    const maxPayload = (options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES) * 2;
    this.wss = server
      ? new WebSocketServer({ server, maxPayload })
      : new WebSocketServer({ port, host, maxPayload });

    this.ready = new Promise((resolve, reject) => {
      // When attaching to an existing HTTP server it may already be listening
      if (server?.listening) {
        resolve();
        return;
      }
      this.wss.once("listening", resolve);
      this.wss.on("error", (err) => {
        // Not listening, so whoever tries another port can have the file.
        if (!server && this.store instanceof FileStore && !this.wss.address()) this.store.close();
        reject(err);
      });
    });

    this.wss.on("connection", (ws, req) => {
      this.handleConnection(ws, req).catch((err) => {
        this.report(err, "", "");
        refuse(ws, 1011, "Internal error");
      });
    });
  }

  private openStore(options: BlazeSyncServerOptions): SyncStore {
    const { file, store } = options;
    if (store) {
      if (file) throw new TypeError("[blazefw] sync: `file` and `store` both say where documents go. Keep one of them");
      return store;
    }
    if (file === false) return new DocumentStore(options);
    const report: Report = (cause, collection, id) => this.report(cause, collection, id);
    const files = file === undefined ? defaultStore(options, report) : new FileStore(file, options, report);
    if (!files) return new DocumentStore(options);
    files.onSaved = (documents) => {
      for (const { collection, id } of documents) {
        for (const peer of this.rooms.get(roomKey(collection, id)) ?? []) this.confirm(peer);
      }
    };
    return files;
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  private async handleConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
    const parsed = this.parseUrl(req.url ?? "");
    // First of all, because an error on a socket without a listener ends the process.
    ws.on("error", (err: Error) => this.report(err, parsed?.collection ?? "", parsed?.id ?? ""));

    if (!parsed) {
      // URL doesn't match our prefix pattern — reject with close code 4404
      return refuse(ws, 4404, "Invalid sync URL");
    }
    if (!originAllowed(req, this.origins)) {
      return refuse(ws, 4403, "Pages from this address may not connect. See `origins`");
    }
    if (this.wss.clients.size > this.maxConnections) {
      return refuse(ws, 1013, "Too many connections");
    }

    const { collection, id } = parsed;
    // Whatever the client sends now waits in its socket until it is let in.
    ws.pause();
    const request = toWebRequest(req);
    const access = await this.ask(request, collection, id);
    ws.resume();
    if (typeof access !== "string") return refuse(ws, access.code, access.reason);
    if (ws.readyState !== WebSocket.OPEN) return;

    const peer: Peer = {
      ws,
      request,
      collection,
      id,
      access,
      sending: false,
      stale: false,
      wantsSaved: new URL(request.url).searchParams.has("saved"),
      received: 0,
      confirmed: -1,
    };
    const key = roomKey(collection, id);
    const room = this.rooms.get(key) ?? new Set();
    this.rooms.set(key, room.add(peer));

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => this.handleMessage(peer, data));
    ws.on("close", () => this.handleClose(peer));

    // --- Send current snapshot to the newly connected client ---
    this.sendDocument(peer);
    if (!room.has(peer)) return;
    this.confirm(peer);
    this.scheduleRecheck(peer);
  }

  /** What `before` says, or how to close the connection. */
  private async ask(
    request: Request,
    collection: string,
    id: string,
  ): Promise<SyncAccess | { code: number; reason: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const access = await Promise.race([
        this.before({ request, collection, id }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("`before` did not answer in time")), BEFORE_TIMEOUT_MS);
        }),
      ]);
      if (access === "read" || access === "write") return access;
      this.report(
        new TypeError('[blazefw] sync: `before` must return "read" or "write", or throw Refused'),
        collection,
        id,
      );
      return { code: 4403, reason: new Refused().message };
    } catch (cause) {
      if (isRefused(cause)) return { code: 4000 + cause.status, reason: cause.message };
      this.report(cause, collection, id);
      return { code: 1011, reason: "Internal error" };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Access that ends while someone is connected
  // ---------------------------------------------------------------------------

  /**
   * Ask `before` again for everyone who is connected, now. Call it when someone
   * signs out or loses access, so that it doesn't take until the next round.
   */
  async recheck(): Promise<void> {
    await Promise.all([...this.rooms.values()].flatMap((room) => [...room].map((p) => this.recheckPeer(p))));
  }

  private scheduleRecheck(peer: Peer): void {
    clearTimeout(peer.recheck);
    // Not everyone at the same moment.
    const delay = this.recheckMs * (0.75 + Math.random() / 4);
    peer.recheck = setTimeout(() => void this.recheckPeer(peer), delay);
    peer.recheck.unref();
  }

  private async recheckPeer(peer: Peer): Promise<void> {
    const access = await this.ask(peer.request, peer.collection, peer.id);
    if (!this.rooms.get(roomKey(peer.collection, peer.id))?.has(peer)) return;
    if (typeof access === "string") {
      peer.access = access;
      this.scheduleRecheck(peer);
    } else {
      // Out of the room at once: the closing handshake can take a while.
      this.handleClose(peer);
      refuse(peer.ws, access.code, access.reason);
    }
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  private handleMessage(peer: Peer, data: Buffer | ArrayBuffer | Buffer[]): void {
    const room = this.rooms.get(roomKey(peer.collection, peer.id));
    if (!room?.has(peer)) return;
    peer.received++;
    this.mergeMessage(peer, room, data);
    this.confirm(peer);
  }

  private mergeMessage(peer: Peer, room: Set<Peer>, data: Buffer | ArrayBuffer | Buffer[]): void {
    const { collection, id } = peer;
    const bytes = new Uint8Array(Array.isArray(data) ? Buffer.concat(data) : data);
    if (bytes.length === 0) return;

    if (peer.access !== "write") return this.reject(peer);
    let merged: Uint8Array;
    try {
      merged = this.store.merge(collection, id, bytes);
    } catch (err) {
      this.report(err, collection, id);
      return this.reject(peer);
    }

    // Broadcast merged state to all other peers watching this document
    for (const other of room) if (other !== peer) this.sendDocument(other, merged);
  }

  /** Tell the sender to roll back, and what the document really holds. */
  private reject(peer: Peer): void {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    peer.ws.send(REJECTION_FRAME);
    this.sendDocument(peer);
  }

  /**
   * Tell a client how many of its messages are saved, once all of them are. A
   * rejected one counts as well: it got its answer.
   */
  private confirm(peer: Peer): void {
    if (!peer.wantsSaved || peer.confirmed === peer.received || peer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.isSaved(peer.collection, peer.id)) return;
    peer.confirmed = peer.received;
    peer.ws.send(JSON.stringify({ saved: peer.received }));
  }

  private isSaved(collection: string, id: string): boolean {
    if (this.store instanceof FileStore) return this.store.isSaved(collection, id);
    // Somebody's own store has kept a change when `merge` returns.
    return !this.isMemoryOnly();
  }

  /** Not `instanceof`: a store of somebody's own may be built on this one. */
  private isMemoryOnly(): boolean {
    return this.store.constructor === DocumentStore;
  }

  /**
   * Every frame is the whole document, so a client that reads slowly can skip
   * the ones in between. Queueing them would fill the server's memory.
   */
  private sendDocument(peer: Peer, bytes?: Uint8Array): void {
    if (peer.sending) {
      peer.stale = true;
      return;
    }
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    try {
      bytes ??= this.store.getBytes(peer.collection, peer.id);
    } catch (err) {
      // It can't be read, or there is no room for it now. The client tries again.
      this.report(err, peer.collection, peer.id);
      this.handleClose(peer);
      const full = err instanceof TooLarge;
      return refuse(peer.ws, full ? 1013 : 1011, full ? "Too many documents are open" : "Internal error");
    }
    peer.sending = true;
    peer.ws.send(bytes, () => {
      peer.sending = false;
      if (!peer.stale) return;
      peer.stale = false;
      if (this.rooms.get(roomKey(peer.collection, peer.id))?.has(peer)) this.sendDocument(peer);
    });
  }

  private handleClose(peer: Peer): void {
    clearTimeout(peer.recheck);
    const key = roomKey(peer.collection, peer.id);
    const room = this.rooms.get(key);
    if (!room?.delete(peer) || room.size > 0) return;

    // Nobody needs it in memory now.
    this.rooms.delete(key);
    try {
      this.store.delete(peer.collection, peer.id);
    } catch (err) {
      this.report(err, peer.collection, peer.id);
    }
  }

  private report(cause: unknown, collection: string, id: string): void {
    const err = cause instanceof Error ? cause : new Error(String(cause));
    if (!this.onError) {
      console.error(`[blazefw] sync ${collection}/${id}:`, err);
      return;
    }
    try {
      this.onError(err, collection, id);
    } catch (thrown) {
      console.error("[blazefw] sync: onError threw", thrown);
    }
  }

  // ---------------------------------------------------------------------------
  // URL parsing
  // ---------------------------------------------------------------------------

  /**
   * Parse  /sync/<collection>/<id>  (or with query string).
   * Returns null for non-matching URLs.
   */
  private parseUrl(
    url: string
  ): { collection: string; id: string } | null {
    // Strip query string
    const path = url.split("?")[0]!;
    const prefix = this.pathPrefix + "/";
    if (!path.startsWith(prefix)) return null;

    const rest = path.slice(prefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) return null;

    try {
      const collection = decodeURIComponent(rest.slice(0, slashIdx));
      const id = decodeURIComponent(rest.slice(slashIdx + 1));
      return collection && id ? { collection, id } : null;
    } catch {
      return null; // `%` without two digits after it
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Number of currently connected peers across all documents.
   */
  get peerCount(): number {
    let count = 0;
    for (const room of this.rooms.values()) count += room.size;
    return count;
  }

  /**
   * Number of documents currently held in memory.
   */
  get documentCount(): number {
    return this.store.size;
  }

  /**
   * Delete a document for good, for example when its owner closes their account.
   * Pages that have it open are disconnected and stop trying. `before` decides
   * whether they may start it again.
   */
  async deleteDocument(collection: string, id: string): Promise<void> {
    if (this.store instanceof FileStore) this.store.erase(collection, id);
    else if (this.isMemoryOnly()) this.store.delete(collection, id);
    else throw new TypeError("[blazefw] sync: this server has a `store` of its own. Delete the document there");
    for (const peer of this.rooms.get(roomKey(collection, id)) ?? []) {
      this.handleClose(peer);
      refuse(peer.ws, 4410, "Deleted");
    }
  }

  /**
   * Close all connections and the server, and save what isn't saved yet.
   * Rejects when that fails.
   */
  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.store instanceof FileStore) {
        try {
          this.store.close();
        } catch (err) {
          reject(err);
        }
      }
      for (const room of [...this.rooms.values()]) for (const peer of [...room]) this.handleClose(peer);
      for (const ws of this.wss.clients) ws.terminate();

      this.wss.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

function roomKey(collection: string, id: string): string {
  return JSON.stringify([collection, id]);
}

function refuse(ws: WebSocket, code: number, reason: string): void {
  // A close reason holds 123 bytes, and `ws` throws for more.
  while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1);
  ws.close(code, reason);
  setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS).unref();
}

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

/**
 * Create and start a standalone BlazeSyncServer.
 *
 * @example
 * const server = createSyncServer({
 *   port: 3001,
 *   async before({ request, collection, id }) {
 *     const user = await userFromCookie(request.headers.get("cookie"));
 *     if (!user) throw new Refused(401, "Sign in first");
 *     return (await mayEdit(user, collection, id)) ? "write" : "read";
 *   },
 * });
 * // Clients connect to ws://localhost:3001/sync/<collection>/<id>
 */
export function createSyncServer(options: BlazeSyncServerOptions): BlazeSyncServer {
  return new BlazeSyncServer(options);
}

/**
 * Attach a BlazeSyncServer to an existing Node.js HTTP server.
 * Useful when the sync server shares a port with an Express/Fastify app.
 *
 * @example
 * const http = createServer(expressApp);
 * attachSyncServer(http, { before });
 * http.listen(3000);
 */
export function attachSyncServer(
  server: HttpServer,
  options: DistributiveOmit<BlazeSyncServerOptions, "port" | "host" | "server">
): BlazeSyncServer {
  return new BlazeSyncServer({ ...options, server } as BlazeSyncServerOptions);
}
