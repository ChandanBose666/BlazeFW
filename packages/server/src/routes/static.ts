import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";

/**
 * Serves a built site (`vite build` output). Addresses that aren't a file get
 * index.html, so client-side routes survive a reload. Missing files do not:
 * a script tag that receives HTML fails in a confusing way.
 *
 * `base` is Vite's option of that name: with `/app/`, the page asks for
 * `/app/assets/x.js`. Addresses without it work too, for a proxy that takes it off.
 */
export function site(dir: string, base = "/"): Hono {
  const app = new Hono();
  // A full address or a relative one says nothing about where this server is asked.
  const prefix = /^\/[^/]/.test(base) ? base.replace(/\/$/, "") : "";
  const withoutBase = (path: string) =>
    prefix && (path === prefix || path.startsWith(prefix + "/")) ? path.slice(prefix.length) || "/" : path;

  // Files only: the answer to a call may hold a secret next to something a
  // visitor chose, and its compressed size would then give the secret away.
  const packed = compress();
  app.use("*", (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Vary", "Accept-Encoding");
    // A part of a file has to stay the part that was asked for.
    return c.req.header("range") ? next() : packed(c, next);
  });
  app.use("*", async (c, next) => {
    // Vite puts a content hash in these names.
    if (withoutBase(c.req.path).startsWith("/assets/")) {
      await next();
      if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
      return;
    }
    return next();
  });
  app.get("*", serveStatic({ root: dir, rewriteRequestPath: withoutBase }));
  const index = serveStatic({ root: dir, path: "index.html" });
  app.get("*", (c, next) => {
    const isPage = c.req.header("accept")?.includes("text/html") && !c.req.path.startsWith("/api/");
    return isPage ? index(c, next) : next();
  });
  return app;
}
