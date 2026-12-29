# @blazefw/core

BlazeFW runtime core — the `useSync` hook that connects React components to a CRDT document synced across all peers via a binary WebSocket. This is the **Zero-Fetch Sync** pillar of BlazeFW: no `fetch()`, no REST endpoints, no manual state synchronisation.

## Installation

```bash
npm install @blazefw/core @blazefw/crdt
# peer dependency
npm install react
```

You also need a running sync server (`@blazefw/sync-server`) or a compatible WebSocket endpoint.

## Quick start

```tsx
import { useSync } from '@blazefw/core';

function TodoItem({ id }: { id: string }) {
  const [state, update, status] = useSync('todos', id);

  if (status === 'refused') return <p>You can't open this one.</p>;
  return (
    <div>
      <input
        value={state.title ?? ''}
        disabled={status === 'connecting'}
        onChange={(e) => update('title', e.target.value)}
      />
      <span>{state.done === 'true' ? '✓' : '○'}</span>
      <button onClick={() => update('done', 'true')}>Complete</button>
    </div>
  );
}
```

Every tab, device, or user connected to the same `('todos', id)` pair sees updates in real time — no polling, no REST calls. Who may connect is up to `before` on the [sync server](https://www.npmjs.com/package/@blazefw/sync-server).

## API

### `useSync(collection, id, options?)`

```ts
import { useSync } from '@blazefw/core';

const [state, update, status, saved] = useSync(
  'todos',       // collection name — groups documents by type
  todoId,        // document ID — unique within the collection
  {
    // Optional: override the WebSocket server URL
    // Default: ws://<window.location.host>/sync
    serverUrl: 'ws://localhost:3001',

    // Optional: called when local writes are dropped
    onRollback: (rejectedKeys: string[]) => {
      console.warn('Rolled back:', rejectedKeys);
    },

    // Optional: called for connection errors, and when the server refuses
    onError: (err: Error) => report(err),
  }
);
```

**Returns:** `[state, update, status, saved]`

- `state` — `Record<string, string>` — snapshot of all root CRDT keys, updated on every incoming frame. When `collection` or `id` changes it is empty until the new document arrives
- `update(key, value)` — applies the change locally (optimistic), then sends it to all peers. Each document has its own `update`: one that a timer kept from the previous document writes nothing
- `status` — one of:

| | |
|---|---|
| `connecting` | the document hasn't arrived yet |
| `connected` | in step with the server |
| `offline` | no connection, and trying again. Writes are kept and sent later |
| `refused` | the server said no. Writes are not kept |

- `saved` — `true` once the server has everything this page wrote in its file, so it survives a crash of the server. Needs `@blazefw/sync-server` 0.2.1 with `file` or a `store` of your own. With an older server, or one that keeps documents in memory, it stays `false`

```tsx
<small>{saved ? 'Saved' : status === 'offline' ? 'Not saved yet, no connection' : 'Saving…'}</small>
```

### Typing before the document has arrived

Writes made while `status` is `connecting` show at once and are applied when the document arrives. The exception is a key that turns out to hold something already: that text stays, because nobody saw it yet, and `onRollback` gets the key. Disable the field while `connecting` to avoid that.

### URL scheme

The hook connects to:

```
ws[s]://<host>/sync/<collection>/<id>?saved
```

`?saved` asks the server to say when a write is in its file. On HTTPS pages it automatically uses `wss://`. Override with `options.serverUrl`.

### Optimistic updates and rollbacks

`update()` writes immediately to the local CRDT document and dispatches a React state update — no waiting for the server. If the server rejects the change (sends a `0xFF` rejection frame, for example because this person may only read), the hook automatically:

1. Goes back to the last document the server sent
2. Clears all pending optimistic keys
3. Calls `options.onRollback(rejectedKeys)` so you can show a UI error

```tsx
const [state, update] = useSync('accounts', userId, {
  onRollback: (keys) => toast.error(`Update to ${keys.join(', ')} was rejected`),
});
```

### REJECTION_FRAME constant

```ts
import { REJECTION_FRAME } from '@blazefw/core';

// REJECTION_FRAME === 0xFF
// Used by @blazefw/sync-server to signal a rejected delta
```

## How sync works

1. Hook mounts → lazily loads `@blazefw/crdt` WASM (once per app, deduplicated)
2. Opens WebSocket to `ws://<host>/sync/<collection>/<id>`
3. `before` on the server decides. A refusal closes the connection with a code of 4000 or more, and the hook stops trying
4. Server sends the full document as a binary frame, now and after every change by someone else → merged via `CrdtDoc.merge()`
5. Empty binary frame (0 bytes) = server signals empty doc → hook initialises with empty state
6. `update(key, value)` → applies change to local doc → sends `doc.save()` bytes to server
7. Hook unmount → `doc.free()` releases WASM memory

## Multiple components, same document

Multiple `useSync` calls for the same `(collection, id)` each open their own WebSocket connection. For a shared connection, lift the hook to a common ancestor and pass state down via props or context.

## TypeScript

`state` is typed as `Record<string, string>`. All CRDT values are stored and returned as strings — convert to your domain types at the call site:

```ts
const [state, update] = useSync('settings', userId);

const fontSize = Number(state.fontSize ?? '14');
const darkMode = state.darkMode === 'true';
const tags = state.tags ? JSON.parse(state.tags) : [];
```
