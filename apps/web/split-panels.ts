import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { compile } from "@blazefw/compiler/wasm";
import ts from "typescript";
import type { Plugin } from "vite";
import type { Panels } from "./src/panels.js";

const PANELS_ID = "virtual:split-panels";

const compilerDir = dirname(createRequire(import.meta.url).resolve("@blazefw/compiler/wasm"));
const { version } = JSON.parse(readFileSync(join(compilerDir, "package.json"), "utf8")) as { version: string };

const squash = (code: string) => code.replace(/\s+/g, "");

/** Drops the compiler's own first line, which names the bundle. */
const withoutBanner = (code: string) => code.replace(/^\/\/ \[blazefw:\w+\].*\n/, "").trim();

const parse = (code: string) =>
  ts.createSourceFile("file.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** A statement with the comments above it, without the empty lines. */
const textOf = (statement: ts.Statement) => statement.getFullText().replace(/^\s*\n/, "");

/** Marks the functions that the compiler replaced with a call. */
export const markCalls = (browser: string): Panels["browser"] =>
  parse(browser).statements.map((s) => ({ call: s.getText().includes("__blazefw_rpc("), code: textOf(s) }));

/**
 * Says for each top-level statement which half holds it. A function counts by its
 * body: the browser also has a `signTicket`, but only one that calls the server.
 */
export function label(source: string, server: string, browser: string): Panels["source"] {
  const [inServer, inBrowser] = [squash(server), squash(browser)];
  return parse(source).statements.map((statement) => {
    const telling = ts.isFunctionDeclaration(statement) && statement.body ? statement.body : statement;
    // The compiler prints `;` and brackets its own way at the edges, so compare line by line.
    const lines = telling.getText().split("\n").map(squash).filter((line) => /\w/.test(line));
    const within = (half: string) => lines.every((line) => half.includes(line.replace(/;$/, "").replace(/,$/, "")));
    const [s, b] = [within(inServer), within(inBrowser)];
    if (!s && !b) throw new Error(`[demo] neither half holds:\n${telling.getText()}`);
    return { side: s && b ? "both" : s ? "server" : "browser", code: textOf(statement) };
  });
}

/**
 * Makes the three panels of the page from the compiler's output for `file`, and
 * stops the build if that isn't what the browser or the server really got.
 */
export function splitPanels(file: string): Plugin {
  const make = async () => {
    const source = readFileSync(file, "utf8");
    // The Vite plugin finds out by itself that ./signing-key reads the environment.
    // Were this list wrong, the comparison below would fail.
    const known = [{ source: "./signing-key", names: ["signingKey"] }];
    const { client_js, functions_js } = (await compile(source, known)) as { client_js: string; functions_js: string };
    return { source, client_js, functions_js };
  };

  return {
    name: "demo:split-panels",
    enforce: "pre",
    resolveId: (id) => (id === PANELS_ID ? `\0${PANELS_ID}` : null),

    async load(id) {
      if (id !== `\0${PANELS_ID}`) return null;
      this.addWatchFile(file);
      const { source, client_js, functions_js } = await make();
      const [server, browser] = [withoutBanner(functions_js), withoutBanner(client_js)];
      const panels: Panels = { source: label(source, server, browser), server, browser: markCalls(browser), version };
      return `export default ${JSON.stringify(panels)};`;
    },

    // Runs after @blazefw/vite-plugin has loaded its half of the file.
    async transform(code, id, options) {
      if (id.split("?")[0] !== file) return null;
      const { client_js, functions_js } = await make();
      if (!code.endsWith(options?.ssr ? functions_js : client_js)) {
        this.error(`the page would show something else than the ${options?.ssr ? "server" : "browser"} gets`);
      }
      return null;
    },
  };
}
