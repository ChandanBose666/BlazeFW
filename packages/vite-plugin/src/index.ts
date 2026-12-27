import type { Plugin } from "vite";
import { sliceSource } from "./bridge.js";
import { isServerModule } from "./server-modules.js";

export interface BlazefwPluginOptions {
  /**
   * Glob pattern for files the BlazeFW slicer should process.
   * Defaults to any file whose path includes `.blazefw.tsx`.
   */
  include?: RegExp;
  /**
   * Enable the CRDT WebSocket sync server (useSync hook).
   * Set to `false` for static deployments (Vercel, Netlify, GitHub Pages)
   * where a persistent server process is unavailable.
   * @default true
   */
  sync?: boolean;
  /**
   * Enable the Web Worker sidecar that offloads third-party scripts.
   * Works in static deployments — the worker runs entirely in the browser.
   * @default true
   */
  sidecar?: boolean;
  /**
   * Enable the BlazeFW Inspector DevTools overlay (color-coded component map).
   * Automatically disabled in production builds regardless of this flag.
   * @default true
   */
  inspector?: boolean;
  /**
   * Enable the WCAG accessibility scanner at build time.
   * @default true
   */
  a11y?: boolean;
}

const DEFAULT_PATTERN = /\.blazefw\.tsx?$/;

/**
 * Vite plugin that intercepts BlazeFW component files and routes them
 * through the Rust Slicer instead of Vite's default TypeScript loader.
 *
 * For server builds  → returns the server bundle (no browser APIs).
 * For client builds  → returns the client bundle (RPC stubs replace server fns).
 *
 * @example
 * // vite.config.ts
 * import { blazefw } from '@blazefw/vite-plugin';
 * export default defineConfig({ plugins: [blazefw()] });
 */
export function blazefw(options: BlazefwPluginOptions = {}): Plugin {
  const {
    include,
    sync = true,
    sidecar = true,
    inspector = true,
    a11y = true,
  } = options;

  const pattern = include ?? DEFAULT_PATTERN;

  // Warn at startup when features are disabled so the intent is visible in logs.
  if (!sync) {
    console.log("[blazefw] Sync server disabled — static deployment mode");
  }
  if (!inspector) {
    console.log("[blazefw] Inspector overlay disabled");
  }
  // sidecar / a11y flags are reserved for future build-time gating.
  void sidecar;
  void a11y;

  // Cache keyed by file id → sliced result, cleared on each hot-reload.
  const cache = new Map<string, { server_js: string; client_js: string }>();

  return {
    name: "blazefw-compiler",
    // Run before Vite's esbuild step. After it the JSX and types are gone, and
    // the compiler needs both to tell a component from a server function.
    enforce: "pre",

    // The compiler sees one file at a time, so it can't know that `./db` opens
    // a database. Vite can: stop the build when a server module is about to
    // enter the browser bundle through one of the app's own files.
    resolveId(source, importer, options) {
      if (options?.ssr || !importer || !isServerModule(source)) return null;
      if (/[\\/]node_modules[\\/]/.test(importer)) return null;
      // The dependency pre-scan reads files before they are sliced.
      if ((options as { scan?: boolean } | undefined)?.scan) {
        return { id: source, external: true };
      }
      const file = importer.split("?")[0]!;
      this.error(
        `[blazefw] ${file} imports "${source}", which only works on the server, ` +
          `but this file is part of the browser bundle.\n` +
          `Import "${source}" in the .blazefw.tsx file that uses it. The compiler ` +
          `then keeps that code on the server.`,
      );
    },

    // Tell Vite this plugin handles its own HMR invalidation.
    handleHotUpdate({ file, server }) {
      if (pattern.test(file)) {
        cache.delete(file);
        server.ws.send({ type: "full-reload" });
      }
    },

    async transform(code, id, options) {
      if (!pattern.test(id)) return null;

      const isSSR = options?.ssr ?? false;

      // Use cached result if available (avoids re-running the compiler
      // on every module graph re-evaluation within the same build).
      let sliced = cache.get(id);
      if (!sliced) {
        sliced = await sliceSource(code);
        cache.set(id, sliced);
      }

      return {
        code: isSSR ? sliced.server_js : sliced.client_js,
        // No source map yet — will be added once the Rust codegen emits them.
        map: null,
      };
    },
  };
}
