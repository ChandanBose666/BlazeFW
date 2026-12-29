/**
 * useSync — Zero-Fetch Sync hook for BlazeFW
 *
 * Connects a React component to a CRDT document that is kept in sync with
 * all peers via a binary WebSocket. The hook:
 *
 *  1. Lazily loads the @blazefw/crdt WASM module on first call.
 *  2. Opens a WebSocket to `ws[s]://<host>/sync/<collection>/<id>`.
 *  3. On connect, the server sends the current document as a binary frame.
 *  4. Later frames are the document again, merged into the local one.
 *  5. Returns `[state, update, status, saved]` where:
 *     - `state` is a plain Record<string, string> snapshot of all root keys.
 *       It is empty until the document asked for has arrived.
 *     - `update(key, value)` applies a local change optimistically, saves
 *       the full doc, and sends the bytes to the server over the WebSocket.
 *     - `status` is "connecting", "connected", "offline" or "refused".
 *     - `saved` is true once the server has every write of this page in its
 *       file. Always false when the server keeps documents in memory only.
 *
 * Writes made before the document has arrived are kept. They are applied once
 * it does, except to a key that turns out to hold something already.
 *
 * Dropped connections:
 *  - The hook connects again by itself, after 0.5 s and then ever longer, up
 *    to 10 s. Writes made meanwhile stay in the local doc and are sent once
 *    the server answers. A close code of 4000 or more means the server refused
 *    this visitor or the address, and ends the attempts.
 *
 * Optimistic rollbacks (Task 4.4):
 *  - If the server sends a rejection frame (single byte 0xFF) the local doc
 *    is reloaded from the last document it sent, reverting any optimistic
 *    writes made since.
 *
 * Usage:
 *   const [state, update, status] = useSync("todos", todoId);
 *   update("title", "Buy milk");   // optimistic + synced
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { SyncSession, type SyncState, type SyncStatus } from "./sync-session.js";

export { REJECTION_FRAME } from "./sync-session.js";
export type { SyncState, SyncStatus } from "./sync-session.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UpdateFn = (key: string, value: string) => void;

export type UseSyncResult = [state: SyncState, update: UpdateFn, status: SyncStatus, saved: boolean];

export interface UseSyncOptions {
  /**
   * WebSocket server URL.
   * Defaults to `ws://<window.location.host>/sync`.
   */
  serverUrl?: string;
  /**
   * Called when local writes are dropped: the server didn't accept them, or
   * they were made before the document arrived and it already had a value there.
   * Useful for showing toast notifications or logging.
   */
  onRollback?: (rejectedKeys: string[]) => void;
  /**
   * Called when the WebSocket encounters a non-fatal error, and when the
   * server refuses the connection.
   */
  onError?: (err: Error) => void;
  /**
   * Called when the WebSocket connection closes unexpectedly, and again for
   * every failed attempt to reconnect.
   */
  onClose?: (event: CloseEvent) => void;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/** Build the WebSocket URL for a given collection + document id. */
function buildWsUrl(
  base: string | undefined,
  collection: string,
  id: string
): string {
  if (base) {
    return `${base.replace(/\/$/, "")}/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;
  }
  const proto =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "wss"
      : "ws";
  const host =
    typeof window !== "undefined" ? window.location.host : "localhost:3000";
  return `${proto}://${host}/sync/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;
}

const NOTHING_YET: SyncState = {};

/**
 * useSync(collection, id, options?)
 *
 * @param collection  Logical namespace for the document (e.g. "todos")
 * @param id          Unique document identifier within the collection
 * @param options     Optional configuration
 * @returns           [state, update, status, saved]
 */
export function useSync(
  collection: string,
  id: string,
  options: UseSyncOptions = {}
): UseSyncResult {
  // Names the document: same address, same document.
  const url = buildWsUrl(options.serverUrl, collection, id);

  const [view, setView] = useState<{ url: string; state: SyncState; status: SyncStatus; saved: boolean }>();
  const session = useRef<{ url: string; sync: SyncSession } | null>(null);
  /** Writes made after the first render and before the effect below has run. */
  const waiting = useRef<{ url: string; writes: [key: string, value: string][] }>({ url, writes: [] });

  const latest = useRef({ url, options });
  latest.current = { url, options };

  useEffect(() => {
    // Forget the last session's document, or going back to it would show it stale.
    setView(undefined);
    const sync = new SyncSession(url, {
      onChange: (state, status, saved) => setView({ url, state, status, saved }),
      onRollback: (keys) => latest.current.options.onRollback?.(keys),
      onClose: (event) => latest.current.options.onClose?.(event),
      onError(err) {
        const { onError } = latest.current.options;
        onError?.(err);
        return onError !== undefined;
      },
    });
    session.current = { url, sync };
    if (waiting.current.url === url) {
      for (const [key, value] of waiting.current.writes) sync.update(key, value);
    }
    waiting.current = { url, writes: [] };
    return () => {
      session.current = null;
      sync.close();
    };
  }, [url]);

  // Belongs to one document. After a switch, an `update` that a timer or an old
  // render still holds must not write the old document's text into the new one.
  const update = useCallback(
    (key: string, value: string) => {
      if (session.current?.url === url) return session.current.sync.update(key, value);
      if (latest.current.url !== url) {
        const err = new Error(`[blazefw] update("${key}") was meant for ${url}, which this component no longer uses`);
        const { onError } = latest.current.options;
        return onError ? onError(err) : console.warn(err.message);
      }
      if (waiting.current.url !== url) waiting.current = { url, writes: [] };
      waiting.current.writes.push([key, value]);
    },
    [url]
  );

  // Until the new document's first news, `view` still holds the previous one.
  return view?.url === url
    ? [view.state, update, view.status, view.saved]
    : [NOTHING_YET, update, "connecting", false];
}
