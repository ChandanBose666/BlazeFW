# @blazefw/sync-server

BlazeFW WebSocket sync server — the binary CRDT transport for Zero-Fetch Sync. Decides who may use a document, keeps the people on it in step, refuses what it can't merge, and forgets a document when the last person has left.

## Installation

```bash
npm install @blazefw/sync-server
```

Works in Node.js 20+. No browser support (this is a server-side package).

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
| `maxTotalBytes` | `128_000_000` | all documents together. At this setting the process can grow to about 1 GB |
| `store` | in memory | see below |
| `onError` | logs to the console | `(err, collection, id) => void` |

There is no limit on how often someone sends a change. A person who may write can keep the server busy.

```ts
server.ready;          // a promise: listening
server.peerCount;      // people connected and let in
server.documentCount;  // documents in memory
server.recheck();      // ask `before` again for everyone
server.close();
```

## Keeping documents

By default a document lives in memory and is gone when the last person leaves. `store` puts another place there. Its methods are synchronous, so files or SQLite fit, and a database over the network doesn't:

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

`maxDocumentBytes` and `maxTotalBytes` are the built-in store's. With your own, only a message of twice `maxDocumentBytes` is refused for you.

`DocumentStore`, the built-in one, is exported as well.

## Protocol

```
ws://<host>:<port>/sync/<collection>/<id>
```

Both names are decoded with `decodeURIComponent`.

| Direction | Frame | Meaning |
|---|---|---|
| Server → Client | binary | the whole document: on connect, and after a change by someone else |
| Server → Client | `0xFF` single byte (`REJECTION_FRAME`) | the change was rejected. The document follows |
| Client → Server | binary | an Automerge document or change to merge |

| Close code | Meaning | `useSync` |
|---|---|---|
| `4000` + an HTTP status | refused by `before` or `origins`, or no such address (`4404`) | stops |
| `1009` | a message far over `maxDocumentBytes` | drops that change, connects again |
| `1011` | `before` failed | connects again |
| `1013` | `maxConnections` reached | connects again |

A client that reads slowly gets the latest document and not every one in between.

## Coming from 0.1

- **Say who may connect.** `createSyncServer({ port })` now throws at start. Add `before`, or `public: true` to keep what 0.1 did.
- **A page on another host name** needs `origins`.
- **`host` and `store` work now.** 0.1 documented both and ignored them, so check what you pass.
- Documents called `a/b` in collection `x` and `b` in collection `x/a` are no longer the same one.
