/**
 * How much memory will a serialised Automerge document need?
 *
 * Its length says little: Automerge compresses, so 20 KB can hold 20 MB. This
 * reads the document's table of contents, unpacks what is packed (up to `max`)
 * and counts the operations, all before Automerge itself loads anything.
 *
 * Format: https://automerge.org/automerge-binary-format-spec/
 */

import { constants } from "node:buffer";
import { inflateRawSync } from "node:zlib";

const MAGIC = [0x85, 0x6f, 0x4a, 0x83];
const DOCUMENT = 0;
const CHANGE = 1;
const COMPRESSED_CHANGE = 2;

/** Bit in a column's id: its bytes are packed with DEFLATE. */
const PACKED = 0b1000;
/** The column with one entry per operation: what the operation does. */
const ACTION_COLUMN = 0x42;

/** Rough cost of one operation in memory, whatever its value. */
const BYTES_PER_OPERATION = 64;

export class TooLarge extends Error {
  override name = "TooLarge";
}

class Reader {
  at = 0;
  constructor(readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.at >= this.bytes.length;
  }

  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.at) throw new Error("Not an Automerge document: it ends too early");
    return this.bytes.subarray(this.at, (this.at += length));
  }

  /** Unsigned LEB128. Lengths and counts, so more than 2^53 is nonsense. */
  number(): number {
    let result = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = this.take(1)[0]!;
      result += (byte & 127) * scale;
      if (result > Number.MAX_SAFE_INTEGER) throw new Error("Not an Automerge document: a number is too big");
      if (byte < 128) return result;
    }
  }

  /** Signed LEB128. */
  signed(): number {
    let result = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = this.take(1)[0]!;
      result += (byte & 127) * scale;
      if (result > Number.MAX_SAFE_INTEGER) throw new Error("Not an Automerge document: a number is too big");
      if (byte < 128) return byte & 64 ? result - scale * 128 : result;
    }
  }

  /** `count` items that each start with their own length. */
  skipItems(count: number): void {
    for (let i = 0; i < count; i++) this.take(this.number());
  }

  columns(): { spec: number; length: number }[] {
    const count = this.number();
    const list = [];
    for (let i = 0; i < count; i++) list.push({ spec: this.number(), length: this.number() });
    return list;
  }
}

function unpack(bytes: Uint8Array, max: number): Uint8Array {
  try {
    return inflateRawSync(bytes, { maxOutputLength: Math.min(Math.max(1, max), constants.MAX_LENGTH) });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new TooLarge();
    throw cause;
  }
}

/** Entries in a run-length encoded column of numbers. */
function countRows(column: Uint8Array): number {
  const reader = new Reader(column);
  let rows = 0;
  while (!reader.done) {
    const run = reader.signed();
    if (run > 0) {
      reader.number();
      rows += run;
    } else if (run < 0) {
      for (let i = run; i < 0; i++) reader.number();
      rows -= run;
    } else {
      rows += reader.number();
    }
  }
  return rows;
}

/** Bytes of memory, roughly. Throws `TooLarge` past `max`, and an error for anything malformed. */
export function measure(bytes: Uint8Array, max: number): number {
  let size = 0;
  const add = (n: number) => {
    size += n;
    if (size > max) throw new TooLarge();
  };
  const readColumns = (reader: Reader, columns: { spec: number; length: number }[]) => {
    for (const { spec, length } of columns) {
      let data = reader.take(length);
      if (spec & PACKED) data = unpack(data, max - size);
      add(data.length);
      if ((spec & ~PACKED) === ACTION_COLUMN) add(countRows(data) * BYTES_PER_OPERATION);
    }
  };

  const file = new Reader(bytes);
  if (file.done) throw new Error("Not an Automerge document: it is empty");
  while (!file.done) {
    if (!file.take(4).every((byte, i) => byte === MAGIC[i])) throw new Error("Not an Automerge document");
    file.take(4); // checksum, which Automerge checks
    const type = file.take(1)[0]!;
    let body = file.take(file.number());
    if (type === COMPRESSED_CHANGE) body = unpack(body, max - size);
    else if (type !== DOCUMENT && type !== CHANGE) throw new Error("Not an Automerge document: unknown part");
    const reader = new Reader(body);
    if (type === DOCUMENT) {
      reader.skipItems(reader.number()); // actors
      reader.take(32 * reader.number()); // heads
      const changes = reader.columns();
      const operations = reader.columns();
      // The same id means something else for changes, which have no actions.
      for (const { spec, length } of changes) {
        const data = reader.take(length);
        add(spec & PACKED ? unpack(data, max - size).length : length);
      }
      readColumns(reader, operations);
    } else {
      reader.take(32 * reader.number()); // the changes it builds on
      reader.take(reader.number()); // actor
      reader.number(); // sequence number
      reader.number(); // first operation
      reader.signed(); // time
      reader.take(reader.number()); // message
      reader.skipItems(reader.number()); // other actors
      readColumns(reader, reader.columns());
    }
  }
  return size;
}
