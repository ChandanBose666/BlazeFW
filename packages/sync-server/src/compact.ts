/**
 * Forget a document's history, and keep its values.
 *
 * A document holds every value each field ever had. `useSync` writes the whole
 * text of a field for every letter, so 5,000 letters typed into one field take
 * 12 MB of memory. Once documents outlive their pages that only grows, until
 * the document is over `maxDocumentBytes` and takes no change any more.
 *
 * A page that was offline may still hold the old history, with changes nobody
 * has seen. So each value keeps the counter of the change that wrote it. When
 * two documents are merged, Automerge lets the higher counter win, so an old
 * value still loses to a newer one and a change made offline still counts. The
 * exception is a deletion made offline, which finds nothing to delete. `useSync`
 * has no deletions.
 */

import * as Automerge from "@automerge/automerge";
import type { Doc } from "./document-store.js";

/** Below this, history is no trouble. */
const WORTH_IT_BYTES = 256_000;
/** A document with more fields than this keeps its history: rewriting it takes too long. */
const MAX_FIELDS = 10_000;

/** Values that can be written again as they are. Not counters, whose steps would be lost. */
const PLAIN = new Set(["str", "int", "uint", "f64", "boolean", "null"]);
/** What `encodeChange` has to be told, because JavaScript has one kind of number. */
const DATATYPE: Record<string, string> = { int: "int", uint: "uint", f64: "float64" };

interface Field {
  key: string;
  type: string;
  value: unknown;
  counter: number;
}

/**
 * The same document without its history. `undefined` when that isn't worth it,
 * or when the document holds more than plain fields and might lose something.
 *
 * @param bytes what `measure` says about the document
 */
export function compact(doc: Doc, bytes: number): Doc | undefined {
  if (bytes < WORTH_IT_BYTES) return undefined;
  const fields = readFields(doc);
  if (!fields) return undefined;
  const values = fields.reduce((n, f) => n + f.key.length + String(f.value).length + 64, 0);
  if (bytes < 2 * values || !onlySets(doc)) return undefined;

  const changes: Automerge.Change[] = [];
  // Two people can have used the same counter for different fields. One person can't.
  for (const run of withoutRepeats(fields)) {
    // A new one each time: Automerge takes the same actor and number for the same change.
    const actor = Automerge.getActorId(Automerge.init());
    let deps: string[] = [];
    let seq = 0;
    for (const part of consecutive(run)) {
      const change = Automerge.encodeChange({
        actor,
        seq: ++seq,
        startOp: part[0]!.counter,
        deps,
        time: 0,
        message: null,
        ops: part.map(({ key, type, value }) => ({
          action: "set",
          obj: "_root",
          key,
          value: value as Automerge.ScalarValue,
          ...(DATATYPE[type] && { datatype: DATATYPE[type] }),
          pred: [],
        })),
      } as unknown as Automerge.DecodedChange);
      deps = [Automerge.decodeChange(change).hash!];
      changes.push(change);
    }
  }
  const [small] = Automerge.applyChanges(Automerge.init<Record<string, unknown>>(), changes);
  return small;
}

/** Every field with the change that won it, oldest first. */
function readFields(doc: Doc): Field[] | undefined {
  const backend = Automerge.getBackend(doc);
  const keys: string[] = backend.keys("/");
  if (keys.length > MAX_FIELDS) return undefined;
  const fields: Field[] = [];
  for (const key of keys) {
    let best: (Field & { actor: string }) | undefined;
    for (const [type, value, op] of backend.getAll("/", key) as [string, unknown, string][]) {
      if (!PLAIN.has(type) || !op.includes("@")) return undefined;
      const [counter, actor] = [Number(op.split("@")[0]), op.split("@")[1]!];
      if (!best || counter > best.counter || (counter === best.counter && actor > best.actor)) {
        best = { key, type, value, counter, actor };
      }
    }
    if (best) fields.push(best);
  }
  return fields.sort((a, b) => a.counter - b.counter);
}

/**
 * A deleted field leaves no trace but its history. Without it, a page that was
 * offline would bring the field back.
 *
 * The quick answer: deletions are counted in the changes, and aren't among the
 * operations a document lists. After loading, Automerge counts too many for a
 * change that `compact` wrote, so when the numbers differ, look.
 */
function onlySets(doc: Doc): boolean {
  const changes = Automerge.getChangesMetaSince(doc, []);
  const operations = changes.reduce((n, { startOp, maxOp }) => n + maxOp - startOp + 1, 0);
  if (operations === Automerge.stats(doc).numOps) return true;
  return Automerge.getAllChanges(doc).every((change) =>
    Automerge.decodeChange(change).ops.every((op) => (op.action as string) !== "del"),
  );
}

function withoutRepeats(fields: Field[]): Field[][] {
  const runs: Field[][] = [];
  const seen = new Map<number, number>();
  for (const field of fields) {
    const nth = seen.get(field.counter) ?? 0;
    seen.set(field.counter, nth + 1);
    (runs[nth] ??= []).push(field);
  }
  return runs;
}

/** The operations of one change have counters without gaps. */
function consecutive(fields: Field[]): Field[][] {
  const parts: Field[][] = [];
  for (const field of fields) {
    const part = parts.at(-1);
    if (part && part.at(-1)!.counter + 1 === field.counter) part.push(field);
    else parts.push([field]);
  }
  return parts;
}
