/**
 * DocumentStore — CRDT documents in memory. FileStore adds the file.
 *
 * Holds one Automerge document per (collection, id) pair.
 * The stored value is always the *merged* binary representation —
 * new clients receive it as their initial snapshot, and each incoming
 * client delta is merged in before being broadcast to peers.
 *
 * Thread safety: Node.js is single-threaded, so no locking is required.
 */

import * as Automerge from "@automerge/automerge";
import { measure, TooLarge } from "./measure.js";

/** What the sync server needs from a place that keeps documents. */
export interface SyncStore {
  has(collection: string, id: string): boolean;
  /** The serialised document, and an empty one if there is none yet. */
  getBytes(collection: string, id: string): Uint8Array;
  /** Merge a client's bytes in and return the result. Throw to refuse them. */
  merge(collection: string, id: string, incoming: Uint8Array): Uint8Array;
  /** The last person has left. A store that keeps documents does nothing here. */
  delete(collection: string, id: string): void;
  readonly size: number;
}

export interface DocumentStoreLimits {
  /** Largest document in memory, with its history. Default: 32 MB */
  maxDocumentBytes?: number;
  /** All documents together. Default: 128 MB */
  maxTotalBytes?: number;
}

export const DEFAULT_MAX_DOCUMENT_BYTES = 32_000_000;
export const DEFAULT_MAX_TOTAL_BYTES = 128_000_000;

export type Doc = Automerge.Doc<Record<string, unknown>>;

export interface Entry {
  doc: Doc;
  /** What it takes in memory, roughly. */
  bytes: number;
}

export class DocumentStore implements SyncStore {
  protected docs = new Map<string, Entry>();
  protected total = 0;
  private readonly maxDocument: number;
  protected readonly maxTotal: number;

  constructor(limits: DocumentStoreLimits = {}) {
    this.maxDocument = limits.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
    this.maxTotal = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  /** Not `a/b`: collection "a/b" with id "c" is another document than "a" with "b/c". */
  protected key(collection: string, id: string): string {
    return JSON.stringify([collection, id]);
  }

  protected entry(collection: string, id: string): Entry {
    const key = this.key(collection, id);
    let entry = this.docs.get(key);
    if (!entry) {
      entry = this.readEntry(collection, id);
      this.docs.set(key, entry);
      this.total += entry.bytes;
    }
    return entry;
  }

  /** A document that isn't in memory. */
  protected readEntry(_collection: string, _id: string): Entry {
    return { doc: Automerge.init(), bytes: 0 };
  }

  /**
   * Return the serialised bytes for the document at (collection, id).
   * Creates an empty document if none exists yet.
   */
  getBytes(collection: string, id: string): Uint8Array {
    return Automerge.save(this.entry(collection, id).doc);
  }

  /**
   * Merge incoming bytes (from a client) into the stored document.
   *
   * Returns the updated serialised bytes so the caller can broadcast
   * them to all other connected peers.
   *
   * Throws if the bytes are not a valid Automerge document, or if the result
   * would be over a limit. The stored document is then as it was.
   */
  merge(collection: string, id: string, incomingBytes: Uint8Array): Uint8Array {
    let incoming: number;
    try {
      incoming = measure(incomingBytes, this.maxDocument);
    } catch (cause) {
      throw cause instanceof TooLarge ? this.tooLarge(collection, id) : cause;
    }
    const entry = this.entry(collection, id);
    const remote = Automerge.load<Record<string, unknown>>(incomingBytes);

    // Merging changes the stored document for good. When both together might be
    // over a limit, try it on a copy.
    const room = this.maxTotal - (this.total - entry.bytes);
    const max = Math.min(this.maxDocument, room);
    const risky = entry.bytes + incoming > max;
    const merged = Automerge.merge(risky ? Automerge.clone(entry.doc) : entry.doc, remote);
    const saved = Automerge.save(merged);
    let bytes: number;
    try {
      bytes = measure(saved, risky ? max : Infinity);
    } catch (cause) {
      throw cause instanceof TooLarge ? this.tooLarge(collection, id) : cause;
    }
    this.total += bytes - entry.bytes;
    entry.doc = merged;
    entry.bytes = bytes;
    return saved;
  }

  private tooLarge(collection: string, id: string): Error {
    return new TooLarge(
      `${collection}/${id} would be over maxDocumentBytes (${this.maxDocument}), ` +
        `or all documents together over maxTotalBytes (${this.maxTotal})`,
    );
  }

  /**
   * Remove the document from the store.
   * Called when all clients for a document have disconnected (optional GC).
   */
  delete(collection: string, id: string): void {
    const key = this.key(collection, id);
    this.total -= this.docs.get(key)?.bytes ?? 0;
    this.docs.delete(key);
  }

  /** Total number of documents currently held in memory. */
  get size(): number {
    return this.docs.size;
  }

  /** Check whether a document exists for the given (collection, id). */
  has(collection: string, id: string): boolean {
    return this.docs.has(this.key(collection, id));
  }
}
