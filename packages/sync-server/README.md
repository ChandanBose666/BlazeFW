# @blazefw/sync-server

BlazeFW WebSocket sync server — the binary CRDT transport for Zero-Fetch Sync. Decides who may use a document, keeps the people on it in step, refuses what it can't merge, and keeps documents in a file.

## Installation

```bash
npm install @blazefw/sync-server
```

Works in Node.js 20+, and needs 22.13+ to keep documents in a file. No browser support (this is a server-side package).

## Quick start

```ts
import { createSyncServer, Refused } from '@blazefw/sync-server';

const server = createSyncServer({
  port: 3001,
  async before({ request, collection, id }) {
    const user = await userFromCookie(request.headers.get('cookie'));
    if (!user) throw new Refused(401, 'Sign in first');
    if (collection === 'drafts' && id === user.id) return 'write';
    throw new Refused(403);
  },
});
await server.ready;

// Clients connect to: ws://localhost:3001/sync/<collection>/<id>
```

On an existing HTTP server (Express, Fastify, plain `http.Server`), so that it shares the port:

```ts
import { createServer } from 'node:http';
import { attachSyncServer } from '@blazefw/sync-server';

const http = createServer(app);
attachSyncServer(http, { before });
http.listen(3000);
```

## Who may use a document

`before` runs for each connection, before anything is sent or stored.

| It | The visitor |
|---|---|
| returns `'write'` | gets the document and may change it |
| returns `'read'` | gets the document. Changes are rejected, and rolled back in the browser |
| throws `Refused(status, message)` | gets nothing. `useSync` stops trying, with `status` `'refused'` |
| returns anything else | is refused as well, and the server logs why |
| throws another error, or takes over 10 seconds | is turned away, and `useSync` tries again later |

- `request` is a web `Request` with the headers the browser sent when it connected, cookies included. The same `userFromCookie` works here and in `blazefw.server.ts`, and so does the `Refused` from `@blazefw/server`.
- `collection` and `id` are decoded. They come from the visitor, so check them.
- Instead of `before`, `public: true` lets everyone who can reach the server read and change every document. The server doesn't start without one of the two.

### When access ends

`before` runs again about once a minute for everyone who is connected, with the headers they came with, so a session that is gone from your database ends the connection. `recheckSeconds` changes how often. To not wait for it, for example at sign-out:

```ts
await server.recheck();
```

### Pages of other sites

A browser lets any site open a WebSocket to yours, with your visitor's cookies. So a connection from a page has to come from the same host name (the port may differ). When your page is on another host name, or a proxy changes `Host` without setting `X-Forwarded-Host`, list the pages that may connect. The list then counts alone:

```ts
createSyncServer({ before, origins: ['https://example.com'] });
```

Programs that aren't browsers can send any `Origin` or none. Only `before` stops those.

## Options

| | Default | |
|---|---|---|
| `before` or `public: true` | none | one of them is required |
| `port` | `3001` | |
| `host` | every address of the machine | `'localhost'` keeps other machines out |
| `pathPrefix` | `'/sync'` | |
| `origins` | the same host name | see above |
| `recheckSeconds` | `60` | |
| `maxConnections` | `10_000` | more are told to try later |
| `maxDocumentBytes` | `32_000_000` | one document in memory, with its history. A change past it is rejected |
| `maxTotalBytes` | `128_000_000` | all open documents together. At this setting the process can grow to about 1 GB. Whoever opens one more is told to try later |
| `file` | `'sync-data/sync.db'` | where documents are kept, or `false` to keep none, see below |
| `maxFileBytes` | `1_000_000_000` | what all documents in the file may take. A change that needs more is rejected |
| `store` | none | your own place for documents instead of a file, see below |
| `onError` | logs to the console | `(err, collection, id) => void` |

There is no limit on how often someone sends a change. A person who may write can keep the server busy.

```ts
server.ready;          // a promise: listening
server.peerCount;      // people connected and let in
server.documentCount;  // documents in memory
server.recheck();      // ask `before` again for everyone
server.deleteDocument(collection, id); // a promise: for good
server.close();        // a promise: everything written
```

## Keeping documents

```ts
createSyncServer({ before });                              // sync-data/sync.db
createSyncServer({ before, file: '/data/sync.db' });       // another place
createSyncServer({ before, file: false });                 // in memory only
```

A document is still there after everyone has left, after a restart and after a crash. The server says at the start where the file is.

- **Many hosts start each deploy with a fresh disk**, containers above all. The documents are then gone with the old one. Put `file` on a volume there.
- **The default place** is `sync-data/sync.db`, in the folder where you start the server. So start it from the same folder each time, or set `file`. The server makes `sync-data` itself, with a `.gitignore` that keeps it out of git. If you build a container image from that folder, add `sync-data` to `.dockerignore`.
- **A `file` of your own** can be a path or a `file:` URL. Its folder has to exist, so that a volume which isn't mounted is an error at the start, and not a file in the wrong place. Keep it out of git yourself.
- **It holds every document, and `before` doesn't guard it.** Don't put it where your web server finds it. Vite's dev server serves any file of the project, so `@blazefw/vite-plugin` 0.3.1 makes it refuse `sync.db`. For another name, add it to `server.fs.deny`.
- **It is one SQLite file**, and needs Node 22.13 or newer. There is nothing to install. Node 22 prints a warning that SQLite is experimental there, newer versions don't.
- **One server per file.** A second one waits 5 seconds for the first to stop, and then doesn't start. Tests that start servers side by side want `file: false`. A disk shared over the network may not tell two servers apart, so use a local one.
- **Writes** happen a moment after a change, up to ten times a second, less often when the disk is slow. When the disk is full, changes stay in memory, `onError` hears of it, and the server goes on trying.
- **To stop**, call `await server.close()`. It writes what is left, and rejects if it can't.
- **To copy the file**, stop the server first. While it runs, and after a crash, `sync.db-wal` belongs to it: keep the two together.
- **The file has a limit**, `maxFileBytes`, 1 GB unless you change it. At the limit every document can still be read and deleted, but a change that needs more room is rejected: the page goes back to the last saved text, `onRollback` names the fields, and `onError` on the server says why. Set it below what your disk has. Every person who may make documents can use it up, so let `before` decide which documents there can be.

### When the file can't be used

| | |
|---|---|
| You set `file` | the server doesn't start |
| You didn't, and there are documents in `sync-data/sync.db` | the server doesn't start. Going on without them would show everyone empty pages |
| You didn't, and there is no file yet: an old Node, a disk that is read-only | the server starts, keeps nothing, and warns about it |

### Is it saved?

`useSync` returns a fourth value for that:

```tsx
const [doc, update, status, saved] = useSync('notes', id);
<small>{saved ? 'Saved' : 'Saving…'}</small>
```

`saved` is true once every write of this page is in the file. It is false while the page is offline with new changes or the disk is full, and always false when the server keeps documents in memory only.

### Deleting

```ts
await server.deleteDocument('notes', id);
```

What people type stays on your disk until you delete it, also when nobody opens it again. There is no expiry. So call this when someone deletes a document or closes their account. To delete everything, stop the server and delete the file, with its `-wal` file if there is one.

`deleteDocument` removes the document for good, and overwrites its text in the file. Copies you made of the file still have it. Pages that have it open are disconnected, and `useSync` stops with `status` `'refused'`. A page that was offline at that moment still has its copy and sends it when it is back, so have `before` refuse documents that shouldn't come back.

### Long documents

A document holds every value that each field ever had. For `useSync` that is the whole text of the field for each letter, so typing gets slower as the document grows, and at about 8,000 letters typed into one field it reaches the default `maxDocumentBytes`. From then on changes to it are rejected.

When it keeps documents in a file, the server drops that history as soon as nobody has the document open, and keeps the values. A page that was offline meanwhile still merges as before: its new changes count, and its old values don't come back. This is for documents of plain fields, as `useSync` writes them. One with lists, nested objects, counters or deleted fields keeps its history.

### Your own place

`store` puts documents somewhere else. Its methods are synchronous, so a database over the network doesn't fit:

```ts
import { createSyncServer, type SyncStore } from '@blazefw/sync-server';

const store: SyncStore = {
  has(collection, id) { /* boolean */ },
  getBytes(collection, id) { /* the document, or an empty one: Automerge.save(Automerge.init()) */ },
  merge(collection, id, incoming) { /* merge, keep and return the result. Throw to reject the change */ },
  delete(collection, id) { /* the last person left. Do nothing here to keep the document */ },
  get size() { /* documents */ },
};
createSyncServer({ before, store });
```

`maxDocumentBytes` and `maxTotalBytes` aren't checked for it. Only a message of twice `maxDocumentBytes` is refused for you. When `merge` returns, pages are told that the change is saved. `deleteDocument` doesn't work with it, because `delete` means that everyone has left.

With a `store`, nothing goes to a file. `DocumentStore`, the one in memory, is exported as well.

## Protocol

```
ws://<host>:<port>/sync/<collection>/<id>
```

Both names are decoded with `decodeURIComponent`. Add `?saved` to hear when your changes are saved.

| Direction | Frame | Meaning |
|---|---|---|
| Server → Client | binary | the whole document: on connect, and after a change by someone else |
| Server → Client | `0xFF` single byte (`REJECTION_FRAME`) | the change was rejected. The document follows |
| Server → Client | text, `{"saved":2}` | the first 2 messages of this connection are in the file, or were rejected. Only with `?saved` in the address |
| Client → Server | binary | an Automerge document or change to merge |

| Close code | Meaning | `useSync` |
|---|---|---|
| `4000` + an HTTP status | refused by `before` or `origins`, no such address (`4404`), or deleted (`4410`) | stops |
| `1009` | a message far over `maxDocumentBytes` | drops that change, connects again |
| `1011` | `before` failed, or the document can't be read | connects again |
| `1013` | `maxConnections` or `maxTotalBytes` reached | connects again |

A client that reads slowly gets the latest document and not every one in between.

## Coming from 0.2

- **Documents are kept now.** 0.2 forgot each one when its last page closed. 0.3 writes them to `sync-data/sync.db` where the server runs. `file: false` keeps what 0.2 did. If what people write shouldn't be kept, set that before you upgrade. Otherwise it stays on disk until you delete it.
- **Who may make documents matters more.** Each one a person may write takes space on your disk from then on.
- **Two servers started from the same folder** need two files, or `file: false`.
- A server with its own `store` changes nothing.
- Programs that speak the protocol themselves see no difference, unless they add `?saved`.

## Coming from 0.1

- **Say who may connect.** `createSyncServer({ port })` now throws at start. Add `before`, or `public: true` to keep what 0.1 did.
- **A page on another host name** needs `origins`.
- **`host` and `store` work now.** 0.1 documented both and ignored them, so check what you pass.
- Documents called `a/b` in collection `x` and `b` in collection `x/a` are no longer the same one.
