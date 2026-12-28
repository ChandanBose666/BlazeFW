import type { IncomingMessage } from "node:http";

/**
 * Throw this in `before` to refuse a connection. The browser gets the status
 * and the message. The same as `Refused` from `@blazefw/server`, which works
 * here too.
 */
export class Refused extends Error {
  override name = "Refused";
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 = 403,
    message = "Not allowed",
  ) {
    super(message);
  }
}

/** Compared by name, so that the class from `@blazefw/server` counts as well. */
export function isRefused(cause: unknown): cause is Refused {
  if (!(cause instanceof Error) || cause.name !== "Refused") return false;
  const { status } = cause as Refused;
  // Anything else is a mistake, and may not even fit in a close code.
  return Number.isInteger(status) && status >= 400 && status <= 499;
}

/** What someone may do with one document. */
export type SyncAccess = "read" | "write";

export interface SyncCall {
  /** The request that opened the connection, for its headers: `request.headers.get("cookie")`. */
  request: Request;
  collection: string;
  id: string;
}

export type Before = (call: SyncCall) => SyncAccess | Promise<SyncAccess>;

export function toWebRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, v);
  }
  return new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`), { headers });
}

const hostname = (url: string) => (URL.canParse(url) ? new URL(url).hostname : undefined);

/** The `origins` option as browsers write origins. Throws for anything else. */
export function readOrigins(origins: readonly string[]): Set<string> {
  return new Set(
    origins.map((o) => {
      const origin = URL.canParse(o) ? new URL(o).origin : "null";
      if (origin === "null") {
        throw new TypeError(`[blazefw] origins: "${o}" is not an address like "https://example.com"`);
      }
      return origin;
    }),
  );
}

/**
 * May the page that opened this connection do so? Browsers let any site open a
 * WebSocket here with the visitor's cookies, and name the site in `Origin`.
 *
 * Without a list, the page has to come from the same host name. The port may
 * differ, as it does for cookies. No `Origin` means no browser, so nobody's
 * cookies were borrowed, and `before` decides alone.
 */
export function originAllowed(req: IncomingMessage, origins?: ReadonlySet<string>): boolean {
  const { origin, host } = req.headers;
  if (origin === undefined) return true;
  if (origins) return URL.canParse(origin) && origins.has(new URL(origin).origin);
  const from = hostname(origin);
  // A proxy may put its own name in Host and the visitor's in X-Forwarded-Host.
  // A page can't set that header on a WebSocket, so it can't cheat with it.
  const forwarded = req.headers["x-forwarded-host"];
  const hosts = [host, ...String(forwarded ?? "").split(",").map((h) => h.trim())].filter(Boolean);
  return Boolean(from) && hosts.some((h) => hostname(`http://${h}`) === from);
}
