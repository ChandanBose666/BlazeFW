import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { inspect } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizePath, type Plugin, type ResolvedConfig, type Rollup } from "vite";

type PluginContext = Rollup.PluginContext;
import { sliceSource, type RpcFunction, type SliceResult, type TypeSources } from "./bridge.js";
import {
  endpointName,
  readArgs,
  RESOLVED_RUNTIME_ID,
  RPC_PREFIX,
  RUNTIME_CODE,
  RUNTIME_ID,
  sendJson,
  toWebRequest,
} from "./rpc.js";
import { loadEnvFiles } from "./env.js";
import { byName, isBlazeServer, isRefused, prepareArgs } from "@blazefw/server/dev";
import {
  findServerFile,
  outdated,
  RESOLVED_SERVER_ENTRY_ID,
  SERVER_ENTRY_ID,
  serverBuildConfig,
  serverEntry,
  wantsServerBuild,
  writeEndpoints,
  type Endpoint,
} from "./server-build.js";
import { findSecrets } from "./secrets.js";
import { IN_NODE_MODULES, isServerFile, ServerGraph, SOURCE_FILE, type PackageOptions, type Resolve } from "./server-graph.js";
import { manifestAbove, reread, sliceWithTypes } from "./type-files.js";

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
   * one it took for a server package, or one that calls out from the browser.
   */
  packages?: PackageOptions;
  /**
   * A call to a server function is checked against the types of its parameters.
   * Where the compiler can't read a type, the argument is passed on unchecked.
   * `"list"` names those arguments when the server is built, `"error"` stops
   * the build at the first file that has one.
   * @default "list"
   */
  uncheckedArgs?: "list" | "error";
}

const DEFAULT_PATTERN = /\.blazefw\.tsx?$/;

/**
 * `define: { "process.env.API_URL": ... }` puts a constant in that place, so the
 * compiler must not take it for the environment. It sees a plain name instead.
 * Only whole variables count: `define: { "process.env": ... }` says nothing about
 * which of them are public.
 */
function definedConstants(define: Record<string, unknown> | undefined) {
  const names = Object.keys(define ?? {}).filter((k) => /^process\.env\.[\w$]+$/.test(k));
  const alias = (i: number) => `__blazefw_define_${i}__`;
  return {
    hide: (code: string) =>
      names.reduce(
        (c, name, i) => c.replace(new RegExp(`${name.replace(/[.$]/g, "\\$&")}(?![\\w$])`, "g"), alias(i)),
        code,
      ),
    show: (code: string) => names.reduce((c, name, i) => c.replaceAll(alias(i), () => name), code),
  };
}

/**
 * What Vite's dev server doesn't serve. An app that has its own list loses these.
 * Vite 8's list, which is longer than the older ones; a test compares the two.
 */
const VITE_DENIES = [
  ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
];
/** Where @blazefw/sync-server keeps documents, with the files SQLite puts next to it. */
const SYNC_FILES = "sync.db*";

/** `./x.ts?raw` and the like ask for something other than the module. */
const NOT_A_MODULE = /[?&](?:raw|url|worker|sharedworker)\b/;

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
    uncheckedArgs = "list",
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
  // And the files its parameter types come from, as they were then.
  // `complete`: every import that those types need was found.
  const cache = new Map<string, { source: string; sliced: SliceResult; types: TypeSources; complete: boolean }>();

  // The ordinary files each .blazefw file's split depends on.
  const helpersOf = new Map<string, string[]>();

  // Exported async functions that go to the browser whole, by file.
  const browserFunctions = new Map<string, string[]>();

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
  // The app renders components on a server of its own (or in a test), so the
  // server half has to include them.
  let rendersOnServer = false;
  let config: ResolvedConfig;
  let graph: ServerGraph;
  let resolveOwn: Resolve = async () => undefined;

  let constants = definedConstants({});

  // Files whose split came from `load`; `transform` has nothing left to do there.
  const loaded = new Set<string>();

  const isSliced = (id: string) => pattern.test(id.split("?")[0]!) && !NOT_A_MODULE.test(id);

  async function slice(ctx: PluginContext, original: string, id: string, isSSR: boolean) {
    const file = id.split("?")[0]!;
    const code = constants.hide(original);
    const withPlugins = async (source: string, importer: string) => {
      const found = await ctx.resolve(source, importer, { skipSelf: true });
      return found && !found.external ? found.id : undefined;
    };
    const server = await graph.serverImports(file, code, withPlugins);
    const calls = await graph.callImports(file, code, withPlugins);
    const outside = await graph.outsideImports(file, code, withPlugins);
    const known = [...server.known, ...calls.known, ...outside.known];
    const files = [...new Set([...server.files, ...calls.files, ...outside.files])];
    // A helper that starts or stops using a server package changes the split.
    for (const helper of files) ctx.addWatchFile(helper);
    helpersOf.set(file, files);

    // Use cached result if available (avoids re-running the compiler
    // on every module graph re-evaluation within the same build).
    let entry = cache.get(file);
    const typesNow = entry && reread(entry.types);
    // A file that wasn't there may be there now, so such a result isn't kept.
    if (!entry?.complete || entry.source !== JSON.stringify([code, known, typesNow])) {
      const { sliced, types, complete } = await sliceWithTypes(
        file,
        (t) => sliceSource(code, known, t),
        async (source, importer) => (await resolveOwn(source, importer)) ?? (await withPlugins(source, importer)),
      );
      entry = { source: JSON.stringify([code, known, types]), sliced, types, complete };
      cache.set(file, entry);
      registerEndpoints(file, entry.sliced.rpc);
      browserFunctions.set(file, entry.sliced.browser_functions);
      const old = isServerBuild ? outdated(config.cacheDir, config.root, file, entry.sliced.rpc) : [];
      if (old.length > 0) {
        ctx.error(
          `[blazefw] ${old.join(", ")} in ${file} changed since the last \`vite build\`, which makes ` +
            `the list of functions and their arguments. Run \`vite build\` first, then \`vite build --ssr\`.`,
        );
      }
      // Warnings, not errors: a rule can be wrong about a wrapped component.
      for (const v of a11y && !isServerBuild ? entry.sliced.violations : []) {
        ctx.warn(`[blazefw] <${v.element}>: ${v.message} (${v.rule}, WCAG ${v.wcag})`);
      }
    }
    const { sliced } = entry;
    // An edited types file changes what a call is checked against. Type imports
    // aren't in Vite's module graph, so nothing else would notice.
    const typeFiles = Object.keys(entry.types.files);
    for (const types of typeFiles) ctx.addWatchFile(types);
    helpersOf.set(file, [...files, ...typeFiles]);
    const unchecked = sliced.rpc.flatMap((fn) =>
      fn.params.filter((p) => p.unchecked.length > 0).map((p) => `${fn.name}(${p.name}): ${p.unchecked.join(", ")}`),
    );
    if (uncheckedArgs === "error" && unchecked.length > 0) {
      ctx.error(
        `[blazefw] ${file} has server functions with arguments that would be passed on unchecked, ` +
          `because the compiler can't read their types:\n  ${unchecked.join("\n  ")}\n` +
          `Write those types out, or set the plugin's uncheckedArgs option to "list".`,
      );
    }
    if (isSSR) return constants.show(rendersOnServer ? sliced.server_js : sliced.functions_js);
    const js = constants.show(sliced.client_js);
    return sliced.rpc.length > 0
      ? `import { __blazefw_rpc } from "${RUNTIME_ID}";\n${js}`
      : js;
  }

  /** `slice`, whose errors say which file they are about. Vite 8 doesn't add that itself. */
  async function sliceNamed(ctx: PluginContext, code: string, id: string, isSSR: boolean) {
    try {
      return await slice(ctx, code, id, isSSR);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      return ctx.error(Object.assign(error, { id: id.split("?")[0]! }));
    }
  }

  const plugin = {
    name: "blazefw-compiler",
    // Run before Vite compiles TypeScript. After that the JSX and types are gone, and
    // the compiler needs both to tell a component from a server function.
    enforce: "pre",

    // `vite build --ssr` without an entry builds the production server.
    config(user, { command }) {
      isServerBuild = wantsServerBuild(user, command);
      return {
        // In dev, Vite serves any file of the project. This one holds what
        // people wrote. Vite adds the list to the app's own, if it has one.
        server: { fs: { deny: [...(user.server?.fs?.deny ? [] : VITE_DENIES), SYNC_FILES] } },
        ...(isServerBuild ? serverBuildConfig(user) : {}),
        // Vite bundles web workers apart, without the app's plugins.
        worker: { plugins: () => [workerPlugin] },
        // Vite's dev server copies packages to a cache folder without the .wasm
        // file that lies next to them, and then answers its address with a page.
        optimizeDeps: { exclude: ["@blazefw/core", "@blazefw/crdt"] },
      };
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

    async load(id, options) {
      if (id === RESOLVED_RUNTIME_ID) return RUNTIME_CODE;
      if (isSliced(id)) {
        // Here and not in `transform`: a source map holds the text that `load`
        // gave, and it is published next to the bundle.
        const file = id.split("?")[0]!;
        if (!existsSync(file)) return null;
        const isSSR = options?.ssr ?? false;
        const code = await sliceNamed(this, await readFile(file, "utf8"), id, isSSR);
        loaded.add(`${isSSR}:${id}`);
        return code;
      }
      if (id !== RESOLVED_SERVER_ENTRY_ID) return null;
      const resolve = config.createResolver();
      const importer = join(config.root, "index.html");
      if (!(await resolve("@blazefw/server", importer, false, true).catch(() => undefined))) {
        this.error("[blazefw] the server build needs @blazefw/server. Add it to your dependencies.");
      }
      // As the browser would get it: resolved for a server, it stays a bare name.
      const installed = await resolveOwn("@blazefw/server", importer).catch(() => undefined);
      const entry = serverEntry(config, installed && manifestAbove(installed)?.version);
      if ("error" in entry) this.error(`[blazefw] ${entry.error}`);
      for (const note of entry.notes) this.warn(`[blazefw] ${note}`);
      return entry.code;
    },

    // In dev, answer the calls here by running the function's server half.
    // Names this app doesn't define fall through, so a `server.proxy` entry for
    // a separate @blazefw/server keeps working.
    configureServer(server) {
      // Vite tells plugins about edits only. A types file that appears, goes or
      // moves changes what calls are checked against just the same.
      const splitAgain = (path: string, gone: boolean) => {
        const file = normalizePath(path);
        for (const [user, entry] of cache) {
          if (gone ? !helpersOf.get(user)?.includes(file) : entry.complete) continue;
          for (const m of server.moduleGraph.getModulesByFile(user) ?? []) {
            server.moduleGraph.invalidateModule(m);
            void server.transformRequest(m.url).catch(() => {});
          }
        }
      };
      // Once for a burst of new files (a checkout, a code generator): each split runs the compiler.
      let added: ReturnType<typeof setTimeout> | undefined;
      server.watcher.on("add", (path) => {
        clearTimeout(added);
        added = setTimeout(() => splitAgain(path, false), 100);
      });
      server.watcher.on("unlink", (path) => splitAgain(path, true));

      type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
      let checkHost: Middleware = (_req, _res, next) => next();
      server.middlewares.use(async (req, res, next) => {
        const endpoint = endpoints.get(endpointName(req.url) ?? "");
        if (!endpoint) return next();
        // Vite 5 and 6 refuse unknown hosts only after the plugins have had their turn.
        let allowed = false;
        checkHost(req, res, () => { allowed = true; });
        if (!allowed) return;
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
          const prepared = prepareArgs(fn.params, args);
          if ("error" in prepared) {
            return sendJson(res, 400, { error: { message: prepared.error, fn: fn.name } });
          }
          const mod = await server.ssrLoadModule(file);
          const impl = mod["__blazefw_functions"]?.[fn.name] ?? mod["default"];
          const run = async () => impl(...prepared.values);

          const found = findServerFile(server.config.root);
          if ("error" in found) throw new Error(found.error);
          if (!found.file) return sendJson(res, 200, await run());
          const guard: unknown = (await server.ssrLoadModule(found.file))["default"];
          if (!isBlazeServer(guard)) {
            throw new Error(`the default export of ${found.file} must be what defineServer() returns`);
          }
          const headers = new Headers();
          const call = { fn: fn.name, args: byName(fn.params, prepared.values, args), request: toWebRequest(req), headers };
          try {
            const result = await guard.handle(call, run);
            headers.forEach((value, name) => res.appendHeader(name, value));
            sendJson(res, 200, result);
          } catch (cause) {
            if (!isRefused(cause)) throw cause;
            headers.forEach((value, name) => res.appendHeader(name, value));
            sendJson(res, cause.status, { error: { message: cause.message, fn: fn.name } });
          }
        } catch (cause) {
          // The terminal gets the details; the browser doesn't, as in production.
          const err = cause instanceof Error ? cause : new Error(inspect(cause));
          server.ssrFixStacktrace(err);
          server.config.logger.error(`[blazefw] ${fn.name}() threw\n${err.stack ?? err.message}`);
          sendJson(res, 500, { error: { message: "Internal server error", fn: fn.name } });
        }
      });
      // By now Vite has added its own.
      return () => {
        const host = server.middlewares.stack.find(
          (layer) => typeof layer.handle === "function" && layer.handle.name === "viteHostCheckMiddleware",
        );
        if (host) checkHost = host.handle as Middleware;
      };
    },

    // The last look at what visitors get. A warning, because some keys are meant
    // to be public and only the author knows.
    generateBundle(_, bundle) {
      if (isSSRBuild) return;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        const inModules = Object.entries(chunk.modules).flatMap(([id, m]) =>
          findSecrets(m.code ?? "").map((s) => ({ ...s, where: id.split("?")[0]!.replace(/^\0/, "") })),
        );
        // Minifying and `define` run last, so look at the finished text as well.
        const rest = findSecrets(chunk.code)
          .filter((s) => !inModules.some((m) => m.shown === s.shown))
          .map((s) => ({ ...s, where: chunk.fileName }));
        for (const { kind, shown, where } of [...inModules, ...rest]) {
          this.warn(
            `[blazefw] ${where} puts what looks like ${kind} in the browser bundle: ${shown}\n` +
              `Read it from process.env in a server function, or keep it in a *.server.ts file.`,
          );
        }
      }
    },

    writeBundle() {
      if (isBuild && !isSSRBuild) {
        // With the files that parameter types come from: the site doesn't load them.
        const types = [...cache.values()].flatMap((entry) => Object.keys(entry.types.files));
        const own = [...this.getModuleIds(), ...types].filter((id) => !IN_NODE_MODULES.test(id) && existsSync(id));
        writeEndpoints(config.cacheDir, config.root, endpoints.values(), new Set(own));
      }
    },

    // A static build has nothing to answer these calls. Say so while someone
    // is looking, not when a visitor presses the button.
    closeBundle() {
      const whole = [...browserFunctions].filter(([, names]) => names.length > 0);
      if (whole.length > 0 && isBuild && !isSSRBuild) {
        const list = whole.map(([file, names]) => `${names.join(", ")} (${relative(config.root, file)})`);
        console.warn(
          `[blazefw] these exported functions run in the browser, and everything in them is public: ` +
            `${list.join("; ")}. They use nothing that only a server has. To keep one on the server, ` +
            `read a value it needs from process.env or from a *.server.ts file.`,
        );
      }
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
      // Vite reads these files for import.meta.env only.
      if (!isBuild && !process.env.VITEST) loadEnvFiles(config.envDir, config.mode);
      isSSRBuild = Boolean(config.build.ssr);
      rendersOnServer =
        config.appType === "custom" || (isSSRBuild && !isServerBuild) || Boolean(process.env.VITEST);
      const resolve = config.createResolver();
      constants = definedConstants(config.define);
      // Not as SSR: what matters is what the browser would get.
      resolveOwn = (source, importer) => resolve(source, importer, false, false);
      graph = new ServerGraph(
        resolveOwn,
        (file) => pattern.test(file),
        packages,
        constants.hide,
      );
    },

    // Tell Vite this plugin handles its own HMR invalidation.
    handleHotUpdate({ file, modules, server }) {
      if (pattern.test(file)) {
        cache.delete(file);
        // Files that call it are checked against what it exports.
        for (const [user, helpers] of helpersOf) {
          if (!helpers.includes(file)) continue;
          for (const m of server.moduleGraph.getModulesByFile(user) ?? []) server.moduleGraph.invalidateModule(m);
        }
        server.ws.send({ type: "full-reload" });
        // Nothing for Vite to update as well: the page is on its way out, and
        // cutting off those requests fills its console with errors.
        return [];
      }
      // Vite only refreshes the import URLs of files that use a changed helper.
      // Naming those files here makes it split them again.
      const users = [...helpersOf]
        .filter(([, helpers]) => helpers.includes(file))
        .flatMap(([user]) => [...(server.moduleGraph.getModulesByFile(user) ?? [])]);
      if (users.length === 0) return;
      // Split them again now, and not when a page next asks: until then calls
      // would be checked against the old types.
      for (const user of users) {
        server.moduleGraph.invalidateModule(user);
        void server.transformRequest(user.url).catch(() => {});
      }
      return [...modules, ...users];
    },

    async transform(code, id, options) {
      const isSSR = options?.ssr ?? false;
      if (isSliced(id)) {
        // Another plugin's `load` came first, or there is no file on disk.
        if (loaded.has(`${isSSR}:${id}`)) return null;
        return { code: await sliceNamed(this, code, id, isSSR), map: null };
      }

      const file = id.split("?")[0]!;
      if (isSSR || !SOURCE_FILE.test(file) || IN_NODE_MODULES.test(file) || /^\0/.test(id)) return null;
      if (NOT_A_MODULE.test(id)) return null;
      if (isServerFile(file)) {
        this.error(
          `[blazefw] ${file} is a server file by its name, but it is part of the browser bundle.\n` +
            `Only server functions in .blazefw files may import it.`,
        );
      }
      if (!(await graph.readsEnvironment(code))) return null;
      this.error(
        `[blazefw] ${file} reads the server's environment (process.env), ` +
          `but this file is part of the browser bundle.\n` +
          `Browsers have no process.env, and a fallback written next to it would be public. ` +
          `Move the part the browser needs to a file of its own, or use import.meta.env.VITE_* for public settings.`,
      );
    },
  } satisfies Plugin;

  // Shares everything with the plugin above, so a call made from a worker gets
  // an endpoint like any other.
  const workerPlugin: Plugin = {
    name: "blazefw-compiler:worker",
    enforce: "pre",
    resolveId: plugin.resolveId,
    load: plugin.load,
    transform: plugin.transform,
    generateBundle: plugin.generateBundle,
  };

  return plugin;
}
