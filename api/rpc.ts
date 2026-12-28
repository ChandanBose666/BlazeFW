// Vercel Function that answers the demo's server functions. The app it runs is
// the output of `vite build --ssr` for apps/web, which exports it instead of
// listening on a port (see apps/web/vite.config.ts). vercel.json rewrites
// /api/__blazefw/:fnName here.
//
// Why not api/__blazefw/[fnName].ts: Vercel skips any path under api/ that has a
// segment starting with "_", so that file would never become a function.
//
// Demo only. ADR-001 still holds: BlazeFW's server is a long-running process,
// and @blazefw/sync-server needs one. Nothing the demo calls may rely on
// in-memory state.
// @ts-ignore -- written by the build, which Vercel runs before it bundles this.
import app from "../apps/web/dist-server/server.js";

export default {
  fetch(request: Request) {
    const url = new URL(request.url);
    // A rewrite may show the original path or its target; accept either.
    const fnName = url.searchParams.get("fnName");
    if (url.pathname === "/api/rpc" && fnName) {
      url.pathname = `/api/__blazefw/${encodeURIComponent(fnName)}`;
    }
    return app.fetch(new Request(url, request));
  },
};
