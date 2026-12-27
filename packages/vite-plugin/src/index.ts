import { join } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { sliceSource, type RpcFunction, type SliceResult } from "./bridge.js";
import {
  endpointName,
  readArgs,
  RESOLVED_RUNTIME_ID,
  RPC_PREFIX,
  RUNTIME_CODE,
  RUNTIME_ID,
  sendJson,
  toPositional,
} from "./rpc.js";
import {
  RESOLVED_SERVER_ENTRY_ID,
  SERVER_ENTRY_ID,
  serverBuildConfig,
  serverEntry,
  wantsServerBuild,
  writeEndpoints,
  type Endpoint,
} from "./server-build.js";
import { ServerGraph, type PackageOptions } from "./server-graph.js";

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
  /**
   * The plugin works out by itself which packages only run on a server. Correct
   * it here: `server` keeps more packages out of the browser, `browser` allows
   * one it took for a server package.
   */
  packages?: PackageOptions;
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
    packages,
  } = options;

  const pattern = include ?? DEFAULT_PATTERN;

  // Warn at startup when features are disabled so the intent is visible in logs.
  if (!sync) {
    console.log("[blazefw] Sync server disabled — static deployment mode");
  }
  if (!inspector) {
    console.log("[blazefw] Inspector overlay disabled");
  }
  // Reserved for future build-time gating.
  void sidecar;

  // Sliced result per file. The source is kept with it because other plugins
  // hand the browser and server builds different code (React's refresh hooks).
  const cache = new Map<string, { source: string; sliced: SliceResult }>();

  // The ordinary files each .blazefw file's split depends on.
  const helpersOf = new Map<string, string[]>();

  // Every server function the browser may call, and the file it lives in.
  const endpoints = new Map<string, Endpoint>();

  function registerEndpoints(file: string, functions: RpcFunction[]): void {
    for (const [name, e] of endpoints) if (e.file === file) endpoints.delete(name);
    for (const fn of functions) {
      const other = endpoints.get(fn.name);
      if (other) {
        throw new Error(
          `[blazefw] two server functions are called "${fn.name}": one in ${other.file}, ` +
            `one in ${file}. They would share the address ${RPC_PREFIX}${fn.name}, so rename one.`,
        );
      }
      endpoints.set(fn.name, { file, fn });
    }
  }

  let isBuild = false;
  let isSSRBuild = false;
  let isServerBuild = false;
  let config: ResolvedConfig;
  let graph: ServerGraph;

  return {
    name: "blazefw-compiler",
    // Run before Vite's esbuild step. After it the JSX and types are gone, and
    // the compiler needs both to tell a component from a server function.
    enforce: "pre",

    // `vite build --ssr` without an entry builds the production server.
    config(user, { command }) {
      isServerBuild = wantsServerBuild(user, command);
      return isServerBuild ? serverBuildConfig(user) : undefined;
    },

    // `transform` keeps server code out of every .blazefw file. What is left is
    // an ordinary file that the browser needs and that also uses a server
    // package. Nothing can split that, so stop the build.
    async resolveId(source, importer, options) {
      if (source === RUNTIME_ID) return RESOLVED_RUNTIME_ID;
      if (source === SERVER_ENTRY_ID) return RESOLVED_SERVER_ENTRY_ID;
      if (options?.ssr || !importer || /^[./\0]/.test(source)) return null;
      const file = importer.split("?")[0]!;
      if (/[\\/]node_modules[\\/]/.test(file)) return null;
      if (!(await graph.isServerPackage(source, file))) return null;
      // The dependency pre-scan reads files before they are sliced.
      if ((options as { scan?: boolean } | undefined)?.scan) {
        return { id: source, external: true };
      }
      this.error(
        `[blazefw] ${file} imports "${source}", which only works on the server, ` +
          `but this file is part of the browser bundle.\n` +
          `Only server functions in .blazefw files may use it. If the browser needs ` +
          `something else from this file, move that to a file of its own. If "${source}" ` +
          `does work in browsers, add it to the plugin's packages.browser option.`,
      );
    },

    async load(id) {
      if (id === RESOLVED_RUNTIME_ID) return RUNTIME_CODE;
      if (id !== RESOLVED_SERVER_ENTRY_ID) return null;
      const resolve = config.createResolver();
      const importer = join(config.root, "index.html");
      if (!(await resolve("@blazefw/server", importer, false, true).catch(() => undefined))) {
        this.error("[blazefw] the server build needs @blazefw/server. Add it to your dependencies.");
      }
      const entry = serverEntry(config);
      if ("error" in entry) this.error(`[blazefw] ${entry.error}`);
      return entry.code;
    },

    // In dev, answer the calls here by running the function's server half.
    // Names this app doesn't define fall through, so a `server.proxy` entry for
    // a separate @blazefw/server keeps working.
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const endpoint = endpoints.get(endpointName(req.url) ?? "");
        if (!endpoint) return next();
        const { file, fn } = endpoint;
        try {
          if (req.method !== "POST") {
            return sendJson(res, 405, { error: { message: "Use POST", fn: fn.name } });
          }
          // A cross-site form can't send this type without a preflight.
          if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
            return sendJson(res, 415, { error: { message: "Send application/json", fn: fn.name } });
          }
          const args = await readArgs(req);
          if (args === "too large") {
            return sendJson(res, 413, { error: { message: "Request body too large", fn: fn.name } });
          }
          if (!args) {
            return sendJson(res, 400, {
              error: { message: "Request body must be a JSON object of named args", fn: fn.name },
            });
          }
          const mod = await server.ssrLoadModule(file);
          const impl = mod["__blazefw_functions"]?.[fn.name] ?? mod["default"];
          sendJson(res, 200, await impl(...toPositional(fn, args)));
        } catch (cause) {
          // The terminal gets the details; the browser doesn't, as in production.
          const err = cause instanceof Error ? cause : new Error(String(cause));
          server.ssrFixStacktrace(err);
          server.config.logger.error(`[blazefw] ${fn.name}() threw\n${err.stack ?? err.message}`);
          sendJson(res, 500, { error: { message: "Internal server error", fn: fn.name } });
        }
      });
    },

    writeBundle() {
      if (isBuild && !isSSRBuild) {
        writeEndpoints(config.cacheDir, config.root, endpoints.values());
      }
    },

    // A static build has nothing to answer these calls. Say so while someone
    // is looking, not when a visitor presses the button.
    closeBundle() {
      if (endpoints.size > 0 && isBuild && !isSSRBuild) {
        console.warn(
          `[blazefw] this build calls ${endpoints.size} server function(s): ` +
            `${[...endpoints.keys()].join(", ")}. Something must answer POST ${RPC_PREFIX}<name>, ` +
            `or those calls fail. Static hosting alone won't; \`vite build --ssr\` builds a server that does.`,
        );
      }
    },

    configResolved(resolved) {
      config = resolved;
      isBuild = config.command === "build";
      isSSRBuild = Boolean(config.build.ssr);
      const resolve = config.createResolver();
      graph = new ServerGraph(
        // Not as SSR: what matters is what the browser would get.
        (source, importer) => resolve(source, importer, false, false),
        (file) => pattern.test(file),
        packages,
      );
    },

    // Tell Vite this plugin handles its own HMR invalidation.
    handleHotUpdate({ file, modules, server }) {
      if (pattern.test(file)) {
        cache.delete(file);
        server.ws.send({ type: "full-reload" });
        return;
      }
      // Vite only refreshes the import URLs of files that use a changed helper.
      // Naming those files here makes it split them again.
      const users = [...helpersOf].filter(([, helpers]) => helpers.includes(file));
      if (users.length === 0) return;
      return [
        ...modules,
        ...users.flatMap(([user]) => [...(server.moduleGraph.getModulesByFile(user) ?? [])]),
      ];
    },

    async transform(code, id, options) {
      if (!pattern.test(id)) return null;

      const isSSR = options?.ssr ?? false;

      const file = id.split("?")[0]!;
      const { known, files } = await graph.serverImports(file, code);
      // A helper that starts or stops using a server package changes the split.
      for (const helper of files) this.addWatchFile(helper);
      helpersOf.set(file, files);
      const source = JSON.stringify([code, known]);

      // Use cached result if available (avoids re-running the compiler
      // on every module graph re-evaluation within the same build).
      let entry = cache.get(id);
      if (entry?.source !== source) {
        entry = { source, sliced: await sliceSource(code, known) };
        cache.set(id, entry);
        registerEndpoints(file, entry.sliced.rpc);
        // Warnings, not errors: a rule can be wrong about a wrapped component.
        for (const v of a11y && !isServerBuild ? entry.sliced.violations : []) {
          this.warn(`[blazefw] <${v.element}>: ${v.message} (${v.rule}, WCAG ${v.wcag})`);
        }
      }
      const { sliced } = entry;

      return {
        code: isSSR
          ? sliced.server_js
          : sliced.rpc.length > 0
            ? `import { __blazefw_rpc } from "${RUNTIME_ID}";\n${sliced.client_js}`
            : sliced.client_js,
        // No source map yet — will be added once the Rust codegen emits them.
        map: null,
      };
    },
  };
}
