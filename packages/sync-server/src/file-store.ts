/**
 * FileStore — documents in one SQLite file, with the open ones in memory.
 *
 * SQLite because the hard parts are done there: a write that is cut off, a disk
 * that is full, two servers on one file, names that no file system would take.
 * It comes with Node, so it is no dependency.
 *
 * Changes are merged in memory and written a moment later, all of them in one
 * transaction. The server tells a page that its change is saved after that.
 */

import { closeSync, existsSync, mkdirSync, openSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import * as Automerge from "@automerge/automerge";
import { compact } from "./compact.js";
import { DocumentStore, type DocumentStoreLimits, type Entry } from "./document-store.js";
import { measure, TooLarge } from "./measure.js";

/** "Blzf", so that nobody's own database is taken for one of these. */
const APPLICATION_ID = 0x426c7a66;
const FORMAT = 1;

const DEFAULT_FOLDER = "sync-data";

/** A server that is stopping may still hold the file. */
const WAIT_FOR_FILE_MS = 5_000;

/** What the file may hold. Strangers can make documents on a public site. */
export const DEFAULT_MAX_FILE_BYTES = 1_000_000_000;

/** Between two writes: ten times what the last one took, within these. */
const PAUSE_MIN_MS = 100;
const PAUSE_MAX_MS = 1_000;
const RETRY_MS = 2_000;
/** While it keeps failing, say so this often. */
const REPORT_EVERY_MS = 60_000;

export interface FileStoreLimits extends DocumentStoreLimits {
  /** All documents in the file. A change that needs more is rejected. Default: 1 GB */
  maxFileBytes?: number;
}

export type Report = (cause: unknown, collection: string, id: string) => void;

interface Unsaved {
  collection: string;
  id: string;
  bytes: Uint8Array;
  /** Nobody has the document open. It leaves memory once it is saved. */
  closed: boolean;
}

export class FileStore extends DocumentStore {
  private readonly db: DatabaseSync;
  private readonly select: StatementSync;
  private readonly upsert: StatementSync;
  private readonly remove: StatementSync;

  private unsaved = new Map<string, Unsaved>();
  private timer?: ReturnType<typeof setTimeout>;
  private nextWrite = 0;
  private reported = -Infinity;
  private readonly maxFile: number;
  /** Bytes in use in the file, at the last write. */
  private used = 0;
  /** What open documents take in it. */
  private stored = new Map<string, number>();
  private isClosed = false;

  /** Called with the documents that have just been written. */
  onSaved: (documents: { collection: string; id: string }[]) => void = () => {};

  constructor(
    file: string | URL,
    limits: FileStoreLimits,
    private readonly report: Report,
  ) {
    super(limits);
    this.maxFile = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    // NaN, from a setting that isn't there, would mean no limit at all.
    if (!(this.maxFile > 0)) throw new TypeError("[blazefw] sync: maxFileBytes must be more than 0");
    this.db = openFile(file);
    this.select = this.db.prepare("SELECT data FROM documents WHERE collection = ? AND id = ?");
    this.upsert = this.db.prepare(
      "INSERT INTO documents (collection, id, data) VALUES (?, ?, ?) " +
        "ON CONFLICT (collection, id) DO UPDATE SET data = excluded.data",
    );
    this.remove = this.db.prepare("DELETE FROM documents WHERE collection = ? AND id = ?");
    this.measureFile();
  }

  // ---------------------------------------------------------------------------
  // Documents
  // ---------------------------------------------------------------------------

  protected override readEntry(collection: string, id: string): Entry {
    const row = this.select.get(collection, id) as { data: Uint8Array } | undefined;
    if (!row) return super.readEntry(collection, id);
    let bytes: number;
    let doc: Entry["doc"];
    try {
      bytes = measure(row.data, Infinity);
      doc = Automerge.load(row.data);
    } catch (cause) {
      // It stays in the file as it is. An empty one in its place would overwrite it.
      throw withCause(`[blazefw] sync: the saved document ${collection}/${id} is damaged`, cause);
    }
    // One that is too big by itself still opens when it is the only one. Those
    // that wait for a full disk don't count: reading has to go on.
    let open = this.total;
    for (const [key, { closed }] of this.unsaved) if (closed) open -= this.docs.get(key)!.bytes;
    if (open > 0 && open + bytes > this.maxTotal) {
      throw new TooLarge(`No room to open ${collection}/${id}: open documents reach maxTotalBytes (${this.maxTotal})`);
    }
    this.stored.set(this.key(collection, id), row.data.length);
    return { doc, bytes };
  }

  override getBytes(collection: string, id: string): Uint8Array {
    const bytes = super.getBytes(collection, id);
    this.reopen(collection, id);
    return bytes;
  }

  override merge(collection: string, id: string, incoming: Uint8Array): Uint8Array {
    const entry = this.entry(collection, id);
    this.checkRoom(collection, id, incoming.length);
    const before = Automerge.getHeads(entry.doc).join();
    const bytes = super.merge(collection, id, incoming);
    this.reopen(collection, id);
    // A page that connects again may send what is here already.
    if (Automerge.getHeads(entry.doc).join() !== before) this.write(collection, id, bytes);
    return bytes;
  }

  /** The last person has left. The document leaves memory, and stays in the file. */
  override delete(collection: string, id: string): void {
    const key = this.key(collection, id);
    const entry = this.docs.get(key);
    if (!entry || this.isClosed) return;
    try {
      const small = compact(entry.doc, entry.bytes);
      if (small) {
        const bytes = Automerge.save(small);
        const size = measure(bytes, Infinity);
        this.total += size - entry.bytes;
        this.docs.set(key, { doc: small, bytes: size });
        this.write(collection, id, bytes);
      }
    } catch (cause) {
      // It is only bigger than it could be.
      this.report(cause, collection, id);
    }
    const unsaved = this.unsaved.get(key);
    if (unsaved) unsaved.closed = true;
    else this.forget(collection, id);
  }

  private forget(collection: string, id: string): void {
    this.stored.delete(this.key(collection, id));
    super.delete(collection, id);
  }

  /** Delete it for good. Throws if the file can't be written, and it is then still there. */
  erase(collection: string, id: string): void {
    this.remove.run(collection, id);
    this.unsaved.delete(this.key(collection, id));
    this.forget(collection, id);
    this.measureFile();
    // Its text is still in SQLite's second file until that is emptied.
    this.db.exec("PRAGMA wal_checkpoint = TRUNCATE");
  }

  override has(collection: string, id: string): boolean {
    return super.has(collection, id) || this.select.get(collection, id) !== undefined;
  }

  isSaved(collection: string, id: string): boolean {
    return !this.unsaved.has(this.key(collection, id));
  }

  private reopen(collection: string, id: string): void {
    const unsaved = this.unsaved.get(this.key(collection, id));
    if (unsaved) unsaved.closed = false;
  }

  // ---------------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------------

  private measureFile(): void {
    const read = (name: string) => Object.values(this.db.prepare(`PRAGMA ${name}`).get()!)[0] as number;
    this.used = (read("page_count") - read("freelist_count")) * read("page_size");
  }

  /** Before the change is merged, because it can't be taken out again. */
  private checkRoom(collection: string, id: string, bytes: number): void {
    const more = (key: string, length: number) => Math.max(0, length - (this.stored.get(key) ?? 0));
    const key = this.key(collection, id);
    const growth = more(key, bytes);
    if (growth === 0) return;
    let waiting = 0;
    for (const [other, unsaved] of this.unsaved) if (other !== key) waiting += more(other, unsaved.bytes.length);
    if (this.used + waiting + growth > this.maxFile) {
      throw new TooLarge(`No room for this change to ${collection}/${id}: the file reaches maxFileBytes (${this.maxFile})`);
    }
  }

  private write(collection: string, id: string, bytes: Uint8Array): void {
    // Only the newest version counts, so a document waits here once at most.
    this.unsaved.set(this.key(collection, id), { collection, id, bytes, closed: false });
    this.schedule();
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, Math.max(0, this.nextWrite - performance.now()));
  }

  /** Write everything that waits. Says what went wrong, if anything did. */
  private flush(): unknown {
    if (this.unsaved.size === 0) return undefined;
    const start = performance.now();
    let failure: unknown;
    let saved: [string, Unsaved][] = [];
    try {
      this.db.exec("BEGIN");
      for (const { collection, id, bytes } of this.unsaved.values()) this.upsert.run(collection, id, bytes);
      this.db.exec("COMMIT");
      saved = [...this.unsaved];
    } catch (cause) {
      failure = cause;
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite has done it already.
      }
      // Perhaps one of them is the problem, or the last space on the disk
      // takes some of them.
      for (const entry of this.unsaved) {
        try {
          this.upsert.run(entry[1].collection, entry[1].id, entry[1].bytes);
          saved.push(entry);
        } catch (own) {
          failure = own;
        }
      }
    }

    for (const [key, { collection, id, bytes, closed }] of saved) {
      this.unsaved.delete(key);
      this.stored.set(key, bytes.length);
      if (closed) this.forget(collection, id);
    }
    if (saved.length > 0) this.measureFile();

    const end = performance.now();
    if (this.unsaved.size > 0) {
      this.nextWrite = end + RETRY_MS;
      this.schedule();
      if (end - this.reported > REPORT_EVERY_MS) {
        this.reported = end;
        const [{ collection, id }] = this.unsaved.values() as Iterable<Unsaved> as [Unsaved];
        this.report(
          withCause(
            `[blazefw] sync: ${this.unsaved.size} document(s) can't be written. They stay in memory, and this goes on trying`,
            failure,
          ),
          collection,
          id,
        );
      }
    } else {
      this.reported = -Infinity;
      this.nextWrite = end + Math.min(Math.max((end - start) * 10, PAUSE_MIN_MS), PAUSE_MAX_MS);
    }
    if (saved.length > 0) this.onSaved(saved.map(([, doc]) => doc));
    return this.unsaved.size > 0 ? failure : undefined;
  }

  /** Write what waits and let go of the file. Throws if something couldn't be written. */
  close(): void {
    if (this.isClosed) return;
    clearTimeout(this.timer);
    const failure = this.flush();
    clearTimeout(this.timer);
    this.isClosed = true;
    this.db.close();
    if (this.unsaved.size > 0) {
      throw withCause(`[blazefw] sync: closed with ${this.unsaved.size} document(s) that couldn't be written`, failure);
    }
  }
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

/**
 * Where documents go when the app doesn't say. The folder is made here, and
 * keeps itself out of git.
 *
 * Without a file there, and no way to make one, this server can only do what it
 * did before it had files: `undefined`. But when there is one, it has people's
 * documents in it. Going on without them would show everyone empty pages, so
 * then opening it has to work, or the server doesn't start.
 */
export function defaultStore(limits: FileStoreLimits, report: Report): FileStore | undefined {
  const folder = resolve(DEFAULT_FOLDER);
  const file = join(folder, "sync.db");
  const hasDocuments = () => (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0;
  try {
    if (getSqlite() && !existsSync(folder)) {
      mkdirSync(folder);
      writeFileSync(join(folder, ".gitignore"), "*\n");
    }
    const store = new FileStore(file, limits, report);
    console.log(
      `[blazefw] sync: documents are kept in ${file}. ` +
        "Set `file` to keep them elsewhere, or `file: false` to keep none.",
    );
    return store;
  } catch (cause) {
    if (cause instanceof TypeError) throw cause; // a wrong option
    if (hasDocuments()) {
      const { message } = cause as Error;
      throw withCause(`${message}. Or set \`file\`, or \`file: false\` to keep no documents`, cause);
    }
    console.warn(
      "[blazefw] sync: NO DOCUMENT IS KEPT. Each one is gone when its last page closes, because no file can be made. " +
        `${(cause as Error).message.replace("[blazefw] sync: ", "")}. ` +
        "Set `file` to a path that works, or `file: false` if this is what you want.",
    );
    return undefined;
  }
}

/** Not an import, so that everything else here works on a Node without it. */
function getSqlite(): typeof import("node:sqlite") | undefined {
  return process.getBuiltinModule?.("node:sqlite");
}

function openFile(file: string | URL): DatabaseSync {
  if (!(file instanceof URL) && (typeof file !== "string" || file === "")) {
    throw new TypeError("[blazefw] sync: `file` must be a path or a file: URL");
  }
  const path = file instanceof URL ? fileURLToPath(file) : resolve(file);

  const sqlite = getSqlite();
  if (!sqlite) {
    throw new Error(`[blazefw] sync: keeping documents needs Node 22.13 or newer. This is ${process.version}`);
  }

  try {
    // Other users of this machine have no business in it. SQLite gives its
    // second file the same rights.
    closeSync(openSync(path, "wx", 0o600));
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    if (code === "ENOENT") throw withCause(`[blazefw] sync: the folder of ${path} doesn't exist`, cause);
    if (code !== "EEXIST") throw withCause(`[blazefw] sync: can't create ${path} (${code})`, cause);
  }

  let db: DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(path);
    // Until this process ends, even in a crash, nobody else gets in. A second
    // server would have its own copy of each document and overwrite this one's.
    db.exec(`PRAGMA busy_timeout = ${WAIT_FOR_FILE_MS}; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE`);
    const read = (sql: string) => Object.values(db!.prepare(sql).get()!)[0] as number;
    const isEmpty = read("SELECT count(*) FROM sqlite_master") === 0;
    const format = read("PRAGMA user_version");
    if (isEmpty && format === 0) {
      db.exec(`
        CREATE TABLE documents (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          data BLOB NOT NULL,
          PRIMARY KEY (collection, id)
        );
        PRAGMA application_id = ${APPLICATION_ID};
        PRAGMA user_version = ${FORMAT};
      `);
    } else if (read("PRAGMA application_id") !== APPLICATION_ID) {
      throw new Error("It is another program's database");
    } else if (format !== FORMAT) {
      throw new Error("A newer version of @blazefw/sync-server made it");
    }
    // FULL: a write counts once the disk has it, and not only the system's cache.
    db.exec("COMMIT; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = 16000000");
    // Text that was replaced or deleted is overwritten, and not only marked as free.
    db.exec("PRAGMA secure_delete = ON");
    return db;
  } catch (cause) {
    db?.close();
    const why: Record<number, string> = {
      5: "Another sync server uses it. Each one needs its own file",
      8: "It can't be written",
      10: "The disk refuses to read or write it",
      14: "It can't be opened",
      26: "It isn't a file that a sync server made, or it is damaged",
    };
    const { errcode, message } = cause as Error & { errcode?: number };
    throw withCause(`[blazefw] sync: can't use ${path}. ${why[(errcode ?? 0) & 0xff] ?? message}`, cause);
  }
}

function withCause(message: string, cause: unknown): Error {
  return Object.assign(new Error(message), { cause });
}
