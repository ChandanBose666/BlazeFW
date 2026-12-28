import { fileURLToPath } from "node:url";
import { blazefw } from "@blazefw/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import { splitPanels } from "./split-panels.js";

const ticket = fileURLToPath(new URL("src/Ticket.blazefw.tsx", import.meta.url)).replaceAll("\\", "/");

/**
 * `vite build --ssr` makes a server that listens on a port. Vercel wants a module
 * it can call instead, so in `--mode vercel` the same server is exported.
 * For this demo only: ADR-001 has BlazeFW's server run as a container.
 */
function exportServer(): Plugin {
  return {
    name: "demo:export-server",
    apply: (config, { mode }) => mode === "vercel" && Boolean(config.build?.ssr),
    transform(code, id) {
      if (id !== "\0virtual:blazefw/server") return null;
      const out = code
        .replace("import { registerServerFn, start }", "import { registerServerFn, createApp }")
        .replace(/^start\(/m, "export default createApp(");
      if (!/createApp }/.test(out) || !/^export default createApp\(/m.test(out)) {
        this.error("@blazefw/vite-plugin writes its server entry differently now. Update exportServer().");
      }
      return { code: out, map: null };
    },
  };
}

export default defineConfig({
  plugins: [blazefw({ sync: false, inspector: false }), splitPanels(ticket), exportServer()],
  build: {
    target: "esnext",
    // So that visitors can read what they got, and compare it with the page.
    minify: false,
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("split-panels")) return "panels";
          if (id.split("?")[0] === ticket) return "Ticket.blazefw";
          if (/node_modules/.test(id)) return "react";
        },
      },
    },
  },
});
