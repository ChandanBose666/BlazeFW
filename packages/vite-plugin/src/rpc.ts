import type { IncomingMessage, ServerResponse } from "node:http";

export const RPC_PREFIX = "/api/__blazefw/";

/** Module the generated client code imports its caller from. */
export const RUNTIME_ID = "virtual:blazefw/rpc";
export const RESOLVED_RUNTIME_ID = "\0" + RUNTIME_ID;

/**
 * The browser half of the wire contract in packages/server/README.md:
 * POST, JSON object of named args, raw JSON result, `{ error }` on failure.
 */
export const RUNTIME_CODE = `
export async function __blazefw_rpc(path, args) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("[blazefw] " + name + "(): no BlazeFW server answered at " + path + " (HTTP " + res.status + ")");
  }
  if (!res.ok) {
    const error = new Error("[blazefw] " + name + "() failed on the server: " + (body?.error?.message ?? "HTTP " + res.status));
    error.status = res.status;
    throw error;
  }
  return body;
}
`;

/** The endpoint name in a request URL, or `null` for any other path. */
export function endpointName(url: string | undefined): string | null {
  const path = url?.split("?")[0] ?? "";
  return path.startsWith(RPC_PREFIX) ? path.slice(RPC_PREFIX.length) : null;
}

/** The request as `before` sees it, with everything but the body, which has been read. */
export function toWebRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, v);
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method,
    headers,
  });
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body ?? null));
}

/** Same limit as @blazefw/server, so a call can't work in dev and fail live. */
const MAX_BODY_BYTES = 1024 * 1024;

/** The request's JSON object, `null` if it isn't one, or "too large". */
export async function readArgs(
  req: IncomingMessage,
): Promise<Record<string, unknown> | null | "too large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Keep reading, so that the browser gets the answer, but store nothing.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  if (size > MAX_BODY_BYTES) return "too large";
  try {
    const args: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
