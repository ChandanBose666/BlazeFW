// Vercel Function that answers the demo's RPC calls with the same Hono app the
// container runs (`packages/server`), so there is one implementation of the
// wire contract. vercel.json rewrites /api/__blazefw/:fnName here.
//
// Why not api/__blazefw/[fnName].ts: Vercel skips any path under api/ that has a
// segment starting with "_", so that file would never become a function.
//
// Demo only. ADR-001 still holds for @blazefw/sync-server, which needs a
// long-running process. Nothing registered here may rely on in-memory state.
import { createApp } from "../packages/server/src/app.js";

const app = createApp();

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
