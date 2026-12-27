import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

/**
 * Serves a built site (`vite build` output). Addresses that aren't a file get
 * index.html, so client-side routes survive a reload. Missing files do not:
 * a script tag that receives HTML fails in a confusing way.
 */
export function site(dir: string): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    // Vite puts a content hash in these names.
    if (c.req.path.startsWith("/assets/")) {
      await next();
      if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
      return;
    }
    return next();
  });
  app.get("*", serveStatic({ root: dir }));
  const index = serveStatic({ root: dir, path: "index.html" });
  app.get("*", (c, next) => {
    const isPage = c.req.header("accept")?.includes("text/html") && !c.req.path.startsWith("/api/");
    return isPage ? index(c, next) : next();
  });
  return app;
}
