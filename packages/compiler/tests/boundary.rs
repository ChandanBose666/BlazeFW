//! What reaches the browser. Each source below is a file someone could
//! plausibly write; the assertions are about the bundle text, because that is
//! what a visitor can read.

use compiler::slicer::{analyze, Outside, ServerImport, SliceResult, Transformer};

fn slice(source: &str) -> SliceResult {
    Transformer::transform(source).expect("transform should succeed")
}

fn error(source: &str) -> String {
    Transformer::transform(source)
        .expect_err("transform should be refused")
        .to_string()
}

#[track_caller]
fn assert_hidden(client: &str, secrets: &[&str]) {
    for s in secrets {
        assert!(!client.contains(s), "`{s}` reached the client bundle:\n{client}");
    }
}

#[test]
fn a_function_using_a_database_import_stays_on_the_server() {
    let r = slice(
        r#"
import pg from 'pg';
const pool = new pg.Pool({ connectionString: 'postgres://admin:hunter2@db/prod' });
export async function listUsers() { return (await pool.query('select * from users')).rows; }
export function Users() { return <button onClick={() => listUsers()}>Users</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["hunter2", "select *", "'pg'", "\"pg\"", "pool"]);
    assert!(r.client_js.contains("__blazefw_rpc"), "listUsers needs a stub");
    assert!(r.client_js.contains("Users"));
    assert!(r.server_js.contains("hunter2"));
}

#[test]
fn a_function_using_a_node_import_stays_on_the_server() {
    let r = slice(
        r#"
import { readFile } from 'node:fs/promises';
export async function readNotes() { return readFile('/srv/private/notes.txt', 'utf8'); }
export function Notes() { return <button onClick={() => readNotes()}>Notes</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["/srv/private", "node:fs"]);
}

#[test]
fn a_dynamic_server_import_counts() {
    let r = slice(
        r#"
export async function rd() { const fs = await import('node:fs/promises'); return fs.readFile('/srv/x'); }
export function B() { return <button onClick={() => rd()}>x</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["/srv/x", "node:fs"]);
}

#[test]
fn arrow_functions_are_stubbed_too() {
    let r = slice(
        r#"
export const charge = async (amount: number) => fetch('https://pay.internal/' + process.env.STRIPE + amount);
export function Pay() { return <button onClick={() => charge(5)}>Pay</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["pay.internal", "process.env"]);
    assert!(r.client_js.contains("charge"));
    assert!(r.client_js.contains("__blazefw_rpc"));
}

#[test]
fn an_unnamed_default_export_is_not_skipped() {
    let r = slice("export default async function () { return process.env.X + 'rule'; }");
    assert_hidden(&r.client_js, &["process.env", "rule"]);
    assert!(r.client_js.contains("export default"));
    let r = slice("export default async () => process.env.X + 'rule';");
    assert_hidden(&r.client_js, &["process.env", "rule"]);
}

#[test]
fn default_parameter_values_are_server_code() {
    let r = slice("export async function f(key = 'sk_default') { return process.env.X + key; }");
    assert_hidden(&r.client_js, &["sk_default"]);
}

#[test]
fn a_private_server_helper_makes_its_caller_server_code() {
    let r = slice(
        r#"
function signToken(id: string) { return process.env.JWT + id; }
export async function login(id: string) { const rule = 'admins-skip-2fa'; return signToken(id) + rule; }
export function Login() { return <button onClick={() => login('a')}>Login</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["admins-skip-2fa", "signToken"]);
    assert!(r.client_js.contains("login"));
}

#[test]
fn a_client_helper_may_call_an_exported_server_function() {
    let r = slice(
        r#"
export async function save(t: string) { return process.env.X + t; }
export async function saveTrimmed(t: string) { return save(t.trim()); }
"#,
    );
    assert!(r.client_js.contains(".trim()"), "helper stays shared:\n{}", r.client_js);
}

#[test]
fn constants_only_the_server_used_go_with_it() {
    let r = slice(
        r#"
import { cap } from './rules';
import { fmt } from './fmt';
const NOTE = 'STAFF-ONLY';
const WRAPPED = [NOTE];
export async function join() { if (cap) throw new Error(WRAPPED[0]); return process.env.K; }
export function J() { return <button onClick={() => join()}>{fmt(1)}</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["STAFF-ONLY", "./rules"]);
    assert!(r.client_js.contains("./fmt"));
}

#[test]
fn server_functions_other_files_import_still_exist() {
    let r = slice("export async function count() { return process.env.COUNT; }");
    assert!(r.client_js.contains("export async function count"), "{}", r.client_js);
    assert_hidden(&r.client_js, &["process.env"]);
    let r = slice("async function count() { return process.env.COUNT; }\nexport { count };");
    assert!(r.client_js.contains("function count"), "{}", r.client_js);
}

#[test]
fn an_export_list_does_not_name_removed_values() {
    let r = slice("const KEY = process.env.KEY;\nexport const a = 1;\nexport { KEY };");
    assert_hidden(&r.client_js, &["KEY"]);
}

#[test]
fn each_name_in_a_shared_declaration_is_classified() {
    let r = slice(
        "export const title = 'Hi', KEY = process.env.KEY;\nexport function T() { return <h1>{title}</h1>; }",
    );
    assert_hidden(&r.client_js, &["process.env"]);
    assert!(r.client_js.contains("title"));
}

#[test]
fn browser_and_server_apis_in_one_function_is_an_error() {
    let e = error("\nexport function save() { window.x = process.env.SECRET; }");
    assert!(e.contains("`save`") && e.contains("line 2"), "{e}");
}

#[test]
fn a_component_reading_a_server_value_is_an_error() {
    let e = error(
        "const LIMIT = Number(process.env.LIMIT);\nexport function Meter() { return <p>{LIMIT}</p>; }",
    );
    assert!(e.contains("`LIMIT`") && e.contains("`Meter`"), "{e}");
}

#[test]
fn a_component_with_state_reading_the_environment_is_an_error() {
    let e = error(
        "import { useState } from 'react';\nexport function A() { const [n] = useState(0); return <p>{n}{process.env.X}</p>; }",
    );
    assert!(e.contains("`A`"), "{e}");
}

#[test]
fn a_server_class_used_by_a_component_is_an_error() {
    let e = error(
        "class Repo { find() { return process.env.DB; } }\nexport function R() { return <button onClick={() => new Repo().find()}>go</button>; }",
    );
    assert!(e.contains("`Repo`"), "{e}");
}

#[test]
fn names_that_only_look_like_globals_are_left_alone() {
    let r = slice(
        r#"
export function wordCount(document: string) { return document.split(' ').length; }
export function pick(o: { window: number }) { return o.window; }
export function step(process: { id: number }) { return process.id; }
"#,
    );
    for name in ["wordCount", "pick", "step"] {
        assert!(r.server_js.contains(name), "{name} missing from server:\n{}", r.server_js);
        assert!(r.client_js.contains(name), "{name} missing from client:\n{}", r.client_js);
    }
}

#[test]
fn environment_checks_do_not_pin_code_to_a_side() {
    let r = slice(
        r#"
export const isBrowser = typeof window !== 'undefined';
export function warn(m: string) { if (process.env.NODE_ENV !== 'production') console.warn(m); }
"#,
    );
    assert!(r.server_js.contains("isBrowser") && r.client_js.contains("warn"));
    assert!(r.client_js.contains("NODE_ENV"));
}

#[test]
fn package_names_are_matched_whole() {
    let r = slice(
        "import { compile } from 'path-to-regexp';\nexport function link(id: string) { return compile('/u/:id')({ id }); }",
    );
    assert!(r.client_js.contains("path-to-regexp"));
}

#[test]
fn types_never_move_code() {
    let r = slice(
        r#"
import type { Pool } from 'pg';
export function label(p: Pool | null): string { return p ? 'on' : 'off'; }
"#,
    );
    assert!(r.client_js.contains("'on'") || r.client_js.contains("\"on\""));
}

#[test]
fn a_server_function_may_hold_markup() {
    let r = slice(
        r#"
import { send } from './mail';
export async function welcome(to: string) { return send(process.env.MAIL_KEY, to, <p>internal copy</p>); }
export function W() { return <button onClick={() => welcome('a')}>Go</button>; }
"#,
    );
    assert_hidden(&r.client_js, &["internal copy", "./mail"]);
}

#[test]
fn parse_errors_say_where() {
    let e = error("const a = 1;\nexport function ( { { {");
    assert!(e.contains("line 2"), "{e}");
}

// --- calls from the browser to the server --------------------------------

#[test]
fn a_stub_sends_its_arguments_by_name() {
    let r = slice(
        "export async function join(bookId: string, email = 'none@x') { return process.env.K + bookId + email; }",
    );
    assert!(
        r.client_js.contains(r#"async function join(bookId, email)"#)
            && r.client_js.contains(r#"return __blazefw_rpc("/api/__blazefw/join", {"#),
        "{}",
        r.client_js
    );
    assert_eq!(r.rpc.len(), 1);
    assert_eq!(r.rpc[0].name, "join");
    let names: Vec<_> = r.rpc[0].params.iter().map(|p| (p.name.as_str(), p.rest)).collect();
    assert_eq!(names, [("bookId", false), ("email", false)]);
}

#[test]
fn unnamed_and_rest_parameters_keep_their_place() {
    let r = slice(
        "export const f = async ({ a }: { a: string }, ...ids: string[]) => process.env.K + a + ids;",
    );
    let names: Vec<_> = r.rpc[0].params.iter().map(|p| (p.name.as_str(), p.rest)).collect();
    assert_eq!(names, [("arg0", false), ("ids", true)]);
    assert!(r.client_js.contains("async (arg0, ...ids)"), "{}", r.client_js);
}

#[test]
fn only_functions_the_browser_may_call_are_listed() {
    let r = slice(
        r#"
function sign(id: string) { return process.env.JWT + id; }
export async function login(id: string) { return sign(id); }
export const KEY = process.env.KEY;
"#,
    );
    let names: Vec<_> = r.rpc.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(names, ["login"]);
}

#[test]
fn the_server_bundle_hands_over_private_endpoints_too() {
    let r = slice(
        "async function count() { return process.env.C; }\nexport function A() { return <button onClick={() => count()}>n</button>; }",
    );
    assert!(r.server_js.contains("__blazefw_functions = { count }"), "{}", r.server_js);
    assert!(!r.client_js.contains("__blazefw_functions"));
}

#[test]
fn accessibility_problems_come_back_with_the_bundles() {
    let r = slice("export function A() { return <img src='a.png' />; }");
    assert_eq!(r.violations.len(), 1);
    assert_eq!(r.violations[0].rule, "missing-alt");
}

// --- imports that lead to server code -------------------------------------

fn known(source: &str, names: Option<&[&str]>) -> ServerImport {
    ServerImport {
        source: source.into(),
        names: names.map(|n| n.iter().map(|s| s.to_string()).collect()),
        browser: false,
        calls: false,
        outside: None,
    }
}

const README_EXAMPLE: &str = r#"
import { db } from './db';
export async function getUser(id: string) { return db.user.findUnique({ where: { id } }); }
export function UserCard({ userId }: { userId: string }) {
    window.analytics.track('view');
    return <button onClick={() => getUser(userId)}>Load User</button>;
}
"#;

#[test]
fn the_readme_example_splits_once_the_import_is_known() {
    let r = Transformer::transform_with(README_EXAMPLE, &[known("./db", Some(&["db"]))]).unwrap();
    assert_hidden(&r.client_js, &["findUnique", "./db"]);
    assert!(r.client_js.contains("__blazefw_rpc(") && r.client_js.contains("UserCard"));
    assert!(r.server_js.contains("findUnique") && !r.server_js.contains("UserCard"));
}

#[test]
fn only_the_server_names_of_a_file_are_held_back() {
    let r = Transformer::transform_with(
        r#"
import { db, format as fmt } from './lib';
export async function q() { return db.all(); }
export function A() { return <p onClick={() => q()}>{fmt(1)}</p>; }
"#,
        &[known("./lib", Some(&["db"]))],
    )
    .unwrap();
    assert!(r.client_js.contains("import { format as fmt } from './lib'"), "{}", r.client_js);
}

#[test]
fn a_component_using_a_server_import_is_an_error() {
    for body in ["window.x = db;", "useState(db);", ""] {
        let src = format!(
            "import {{ db }} from './db';\nexport function A() {{ {body} return <p>{{db.name}}</p>; }}"
        );
        let e = Transformer::transform_with(&src, &[known("./db", Some(&["db"]))])
            .expect_err("must be refused")
            .to_string();
        assert!(e.contains("`A`") && e.contains("line 2"), "{e}");
        assert_eq!(e.matches("line ").count(), 1, "said once: {e}");
        assert!(e.contains("(`db` from \"./db\")"), "says how it knows: {e}");
    }
}

#[test]
fn a_bare_import_of_a_server_file_is_dropped() {
    let r = Transformer::transform_with(
        "import './connect';\nimport './style.css';\nexport const a = 1;",
        &[known("./connect", Some(&[]))],
    )
    .unwrap();
    assert!(!r.client_js.contains("connect") && r.client_js.contains("style.css"));
}

#[test]
fn a_package_marked_for_the_browser_is_left_alone() {
    let hint = ServerImport { browser: true, ..known("stripe", None) };
    let src = "import S from 'stripe';\nexport function a() { return new S('pk'); }";
    let r = Transformer::transform_with(src, &[hint]).unwrap();
    assert!(r.client_js.contains("stripe"));
    assert!(r.rpc.is_empty());
}

#[test]
fn an_ordinary_file_reports_its_server_exports() {
    let a = analyze(
        r#"
import Redis from 'ioredis';
import type { X } from './types';
import { log } from './log';
const client = new Redis('redis://secret');
const read = <T>(key: string): Promise<T> => client.get(key) as Promise<T>;
export const db = { read };
export const getAll = async () => { const m = await import('./more'); return m.all(await read('k')); };
export const format = (n: number) => log(n.toFixed(2));
export const mode = process.env.NODE_ENV;
export default db;
export { client as raw, format as fmt };
"#,
        &[],
    )
    .unwrap();
    assert_eq!(a.server_exports, ["db", "default", "getAll", "raw"]);
    assert_eq!(a.imports, ["./log", "./more", "ioredis"]);
    assert!(a.has_server_code);
}

#[test]
fn server_exports_pass_through_index_files() {
    let hints = [known("./db", Some(&["db", "default"])), known("some-pkg", None)];
    let src = "export { db as database, other } from './db';\nexport * from './db';\nexport * as all from './db';";
    assert_eq!(analyze(src, &hints).unwrap().server_exports, ["all", "database", "db"]);
    assert_eq!(analyze("export * from 'some-pkg';", &hints).unwrap().server_exports, ["*"]);
}

// --- what a server that answers calls loads --------------------------------

#[test]
fn components_and_their_imports_stay_off_the_calls_server() {
    let r = slice(
        r#"
import maps from 'maps-that-need-window';
import { fmt, unused } from './fmt';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import 'dotenv/config';
import { db } from 'pg';
dayjs.extend(utc);
const LIMIT = 5;
export const PAGE = 20;
const Mail = () => <p>hello</p>;
export async function getUser(id: string) { return fmt(db.q(id, LIMIT, dayjs(), <Mail />)); }
export function Chart() { return <p onClick={() => getUser('1')}>{maps.x}{unused}</p>; }
"#,
    );
    for kept in ["LIMIT = 5", "PAGE = 20", "dayjs.extend(utc)", "'dotenv/config'", "{ fmt }", "hello", "{ getUser }"] {
        assert!(r.functions_js.contains(kept), "{kept} is missing:\n{}", r.functions_js);
    }
    assert_hidden(&r.functions_js, &["maps-that", "Chart", "unused"]);
    assert!(r.server_js.contains("Chart"), "an app that renders on the server still gets it");
}

#[test]
fn values_worked_out_from_browser_code_stay_off_the_server() {
    let r = slice(
        "const width = window.innerWidth;\nexport const half = width / 2;\nconsole.log(half);\nconst api = 'x';\nexport { api, width as w };\nexport async function f() { return process.env.X; }",
    );
    for js in [&r.server_js, &r.functions_js] {
        assert_hidden(js, &["width", "half"]);
        assert!(js.contains("api"), "{js}");
    }
}

// --- ways around the split that once worked --------------------------------

const BUTTON: &str = "export function App() { return <button onClick={() => getUser('1')}>Load</button>; }";

/// `setup`, then a server function using `expr`, then a button calling it.
fn client_of(setup: &str, expr: &str) -> String {
    slice(&format!(
        "{setup}\nexport async function getUser(id: string) {{ return {expr} + 'RULE' + id; }}\n{BUTTON}"
    ))
    .client_js
}

#[test]
fn a_value_filled_in_by_server_code_is_server_code() {
    for (setup, expr) in [
        ("import pg from 'pg';\nlet pool: any;\npool = new pg.Pool('hunter2');", "pool.query(id)"),
        ("const c: any = {};\nc.url = process.env.DB ?? 'hunter2';", "c.url"),
        ("const c: any = {};\nObject.assign(c, { url: process.env.DB ?? 'hunter2' });", "c.url"),
        ("const m = new Map();\nm.set('db', process.env.DB ?? 'hunter2');", "m.get('db')"),
        ("let u: any;\n({ DB: u = 'hunter2' } = process.env as any);", "u"),
        ("let u: any;\nfunction init() { u = process.env.DB ?? 'hunter2'; }\ninit();", "u"),
    ] {
        assert_hidden(&client_of(setup, expr), &["hunter2", "RULE"]);
    }
}

#[test]
fn reading_a_value_next_to_server_code_does_not_move_it() {
    let r = slice(
        r#"
const title = 'Hi';
const seen = new Map();
export async function getUser(id: string) { console.log(title); seen.set(id, process.env.X); return 1; }
export function App() { return <button onClick={() => getUser('1')}>{title}</button>; }
"#,
    );
    assert!(r.client_js.contains("title = 'Hi'"), "{}", r.client_js);
}

#[test]
fn a_namespace_counts_as_a_declaration() {
    let js = client_of(
        "import pg from 'pg';\nnamespace db { export const pool = new pg.Pool('hunter2'); }",
        "db.pool.query(id)",
    );
    assert_hidden(&js, &["hunter2", "RULE"]);
}

#[test]
fn every_way_to_reach_the_environment_counts() {
    for setup in [
        "const u = globalThis.process.env.DB;",
        "const u = (globalThis as any)['process'].env.DB;",
        "const u = process?.env?.DB;",
        "declare const process: any;\nconst u = process.env.DB;",
        "import { env } from 'process';\nconst u = env.DB;",
        "declare const Bun: any;\nconst u = Bun.env.DB;",
        "declare const Deno: any;\nconst u = Deno.env.get('DB');",
    ] {
        assert_hidden(&client_of(setup, "u"), &["RULE", "env"]);
    }
}

#[test]
fn a_module_name_in_backquotes_counts() {
    let js = client_of("", "(await import(`node:fs`)).readFileSync('/srv/x')");
    assert_hidden(&js, &["RULE", "/srv/x"]);
}

#[test]
fn builtins_without_a_browser_version_count() {
    for name in ["tls", "dns/promises", "worker_threads", "zlib", "process"] {
        assert_hidden(&client_of(&format!("import x from '{name}';"), "x.y"), &["RULE"]);
    }
    let r = slice("import p from 'process/browser';\nexport const a = p.title;");
    assert!(r.client_js.contains("process/browser"));
}

#[test]
fn re_exports_of_server_code_are_dropped_or_refused() {
    let hints = [known("./db", Some(&["db"])), known("some-pkg", None)];
    let client = |src: &str| Transformer::transform_with(src, &hints).unwrap().client_js;
    let js = client("export { db as store, label } from './db';\nexport * from 'some-pkg';");
    assert!(js.contains("export { label } from './db'"), "{js}");
    assert_hidden(&js, &["store", "some-pkg"]);
    assert_hidden(&client("export { db } from './db';\nexport * as all from './db';"), &["./db"]);
    let e = Transformer::transform_with("export * from './db';", &hints).unwrap_err().to_string();
    assert!(e.contains("line 1") && e.contains("one by one"), "{e}");
}

// --- argument checks ------------------------------------------------------

fn params(signature: &str) -> Vec<compiler::slicer::RpcParam> {
    slice(&format!("{signature} {{ return process.env.X; }}")).rpc[0].params.clone()
}

#[test]
fn parameter_types_become_checks() {
    let p = params(
        r#"
type Item = { sku: string; qty?: number; kind: 'a' | 'b' };
interface Page { size: number }
export async function f(id: string, items: Item[], limit = 5, page: Page, tag: string | null = null,
    flags: Record<string, boolean>, at?: number, ...ids: readonly number[])"#,
    );
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    let opt = |c: serde_json::Value| serde_json::json!({ "union": [c, "undefined"] });
    use serde_json::json;
    assert_eq!(checks, [
        json!("string"),
        json!({ "array": { "object": {
            "sku": "string",
            "qty": opt(json!("number")),
            "kind": { "union": [{ "literal": "a" }, { "literal": "b" }] },
        } } }),
        opt(json!("number")),
        json!({ "object": { "size": "number" } }),
        opt(json!({ "union": ["string", "null"] })),
        json!({ "record": "boolean" }),
        opt(json!("number")),
        json!({ "array": "number" }),
    ]);
    assert!(p.iter().all(|p| p.unchecked.is_empty()));
}

#[test]
fn types_the_compiler_cannot_read_are_named() {
    let p = params(
        r#"
import type { Order } from './types';
interface Child extends Order { a: string }
export async function f(o: Order, when: Date, c: Child, x, y: any, z: { order: Order; id: string }, m: Map<string, number>, n: Partial<Order>, l: Order[])"#,
    );
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked, ["Order", "Date", "Order", "no type", "any", "Order", "Map", "Order", "Order"]);
    assert_eq!(p[5].check, serde_json::json!({ "object": { "order": "any", "id": "string" } }));
}

/// The parameters of `signature`, with other files to take types from.
fn params_with(signature: &str, files: &[(&str, &str, &[(&str, &str)])]) -> SliceResult {
    use compiler::slicer::{TypeFile, TypeSources};
    let links = |l: &[(&str, &str)]| l.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
    let sources = TypeSources {
        imports: links(&[("./types", "types.ts"), ("pkg", "pkg.d.ts")]),
        files: files
            .iter()
            .map(|(key, source, imports)| {
                (key.to_string(), TypeFile { source: source.to_string(), imports: links(imports) })
            })
            .collect(),
    };
    Transformer::transform_with_types(&format!("{signature} {{ return process.env.X; }}"), &[], &sources)
        .expect("transform should succeed")
}

#[test]
fn types_from_other_files_are_checked() {
    use serde_json::json;
    let types = r#"
import { Line } from './line';
import type * as M from './money';
export interface Order { id: string; lines: Line[]; total: M.Money }
export type { Line as Row } from './line';
export * from './more';
interface Hidden { h: number }
export { Hidden as Shown };
export default interface Patch { name?: string }
// Only valid in a .ts file:
export const same = <T>(x: T) => x;
"#;
    let r = params_with(
        r#"
import type { Order, Row, Extra, Shown } from './types';
import Patch, { type Order as O } from './types';
import * as T from './types';
import type { Legacy } from 'pkg';
type Order2 = Order & { z: number };
interface Line { mine: boolean }
export async function f(a: Order, b: Partial<O>, c: T.Order[], d: Order2, e: Row, g: Extra, h: Shown, i: Patch, j: Line, k: Legacy, l: T.Nope)"#,
        &[
            ("types.ts", types, &[("./line", "line.ts"), ("./money", "money.ts"), ("./more", "more.ts")]),
            ("line.ts", "export type Line = { sku: string }", &[]),
            ("money.ts", "export type Money = { cents: number }", &[]),
            ("more.ts", "export * from './types'; export type Extra = 'x';", &[("./types", "types.ts")]),
            ("pkg.d.ts", "export declare interface Legacy { old: boolean }\nexport function f(): void;", &[]),
        ],
    );
    let p = &r.rpc[0].params;
    let opt = |c: serde_json::Value| json!({ "union": [c, "undefined"] });
    let line = json!({ "object": { "sku": "string" } });
    let order = json!({ "id": "string", "lines": { "array": line }, "total": { "object": { "cents": "number" } } });
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        json!({ "object": order }),
        json!({ "object": order.as_object().unwrap().iter().map(|(k, v)| (k.clone(), opt(v.clone()))).collect::<serde_json::Map<_, _>>() }),
        json!({ "array": { "object": order } }),
        json!({ "object": { "id": "string", "lines": { "array": line }, "total": { "object": { "cents": "number" } }, "z": "number" } }),
        line.clone(),
        json!({ "literal": "x" }),
        json!({ "object": { "h": "number" } }),
        json!({ "object": { "name": opt(json!("string")) } }),
        // A name means what it means in the file that uses it.
        json!({ "object": { "mine": "boolean" } }),
        json!({ "object": { "old": "boolean" } }),
        json!("any"),
    ]);
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked[10], "T.Nope");
    assert!(unchecked[..10].iter().all(String::is_empty), "{unchecked:?}");
    assert!(r.wanted_types.is_empty(), "{:?}", r.wanted_types);
}

#[test]
fn imports_that_types_need_are_asked_for() {
    let wanted = |r: &SliceResult| -> Vec<(String, String)> {
        r.wanted_types.iter().map(|w| (w.from.clone(), w.source.clone())).collect()
    };
    let source = r#"
import type { Order } from './types';
import { unused } from './other';
export async function f(a: Order, b: string)"#;
    let r = params_with(source, &[]);
    assert_eq!(wanted(&r), [("".to_string(), "./types".to_string())]);
    assert_eq!(r.rpc[0].params[0].unchecked, ["Order"]);

    let r = params_with(source, &[("types.ts", "export type { Order } from './order'", &[])]);
    assert_eq!(wanted(&r), [("types.ts".to_string(), "./order".to_string())]);

    // A file that can't be read leaves the type unchecked, and the build goes on.
    let r = params_with(source, &[("types.ts", "export type Order = {{{", &[])]);
    assert_eq!(r.rpc[0].params[0].unchecked, ["Order"]);
}

#[test]
fn the_same_files_give_the_same_checks_every_time() {
    let files: &[(&str, &str, &[(&str, &str)])] = &[
        ("types.ts", "export * from './tree'; export * from './a'; export * from './b';", &[("./tree", "tree.ts"), ("./a", "a.ts"), ("./b", "b.ts")]),
        ("tree.ts", "import type { Tag } from './tag';\nexport interface Tree { v: string; tag?: Tag; kids: Tree[] }", &[("./tag", "tag.ts")]),
        ("tag.ts", "export interface Tag { t: string; sub?: Tag[] }", &[]),
        ("a.ts", "export type A = 1", &[]),
        ("b.ts", "export type B = 2", &[]),
    ];
    let run = || {
        let r = params_with("import type { Tree } from './types';\nexport async function f(t: Tree, u: Tree[])", files);
        serde_json::json!(r.rpc).to_string()
    };
    let first = run();
    assert!(first.contains(r#""ref":"Tree""#) && first.contains(r#""ref":"Tag""#), "{first}");
    // The server build compares this text with what the browser build wrote down.
    for _ in 0..30 {
        assert_eq!(run(), first);
    }
}

#[test]
fn models_that_link_to_each_other_are_read_once() {
    use serde_json::json;
    let models: String = (0..30)
        .map(|i| {
            let links: String = (1..=5).map(|k| format!(" r{k}?: M{}[];", (i + k) % 30)).collect();
            format!("interface M{i} {{ id: string;{links} }}\n")
        })
        .collect();
    let started = std::time::Instant::now();
    let p = params(&format!("{models}export async function f(a: M0, b: Partial<M3>)"));
    assert!(started.elapsed().as_millis() < 1000, "{:?}", started.elapsed());
    let size = json!(p).to_string().len();
    assert!(size < 100_000, "{size}");
    assert!(p.iter().all(|p| p.unchecked.is_empty()));
    assert_eq!(p[0].defs.len(), 30);
    assert_eq!(p[0].defs["M7"]["object"]["r1"], json!({ "union": [{ "array": { "ref": "M8" } }, "undefined"] }));

    // A long chain of models is still read to its end.
    let chain: String = (0..100).map(|i| format!("interface C{i} {{ id: string; next?: C{}; again?: C{} }}
", i + 1, i + 1)).collect();
    let p = params(&format!("{chain}interface C100 {{ end: true }}
export async function f(a: C0)"));
    assert!(p[0].unchecked.is_empty(), "{:?}", p[0].unchecked);
    assert_eq!(p[0].defs["C99"]["object"]["next"], json!({ "union": [{ "object": { "end": { "literal": true } } }, "undefined"] }));
    // And one that is too long ends in a name on the list, not in a crash.
    let chain: String = (0..400).map(|i| format!("interface D{i} {{ id: string; next?: D{}; again?: D{} }}
", i + 1, i + 1)).collect();
    let p = params(&format!("{chain}interface D400 {{ end: true }}
export async function f(a: D0)"));
    assert_eq!(p[0].unchecked.len(), 1, "{:?}", p[0].unchecked);

    // What takes a type apart has to look through a name that is used twice.
    let p = params(
        r#"
interface User { id: string; name: string; about: { city: string; street: string; postcode: string; country: string } }
type Tags = Array<'a-rather-long-tag' | 'another-rather-long-tag' | 'and-a-third-one-to-be-sure'>;
type Keys = 'id' | 'name' | 'about-which-is-long-enough-to-be-referred-to-by-name-and-not-written-out';
interface Admin extends User { level: number }
export async function f(u: User, a: Partial<User>, b: Pick<User, 'id'>, c: Omit<User, 'about'>, d: Required<User>,
    e: User & { extra: boolean }, g: Admin, h: Tags, i: [number, ...Tags], j: Keys, k: Pick<User, Keys>)"#,
    );
    let about = json!({ "object": { "city": "string", "street": "string", "postcode": "string", "country": "string" } });
    let user = json!({ "object": { "id": "string", "name": "string", "about": about } });
    let opt = |c: serde_json::Value| json!({ "union": [c, "undefined"] });
    let tag = json!({ "union": [{ "literal": "a-rather-long-tag" }, { "literal": "another-rather-long-tag" }, { "literal": "and-a-third-one-to-be-sure" }] });
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks[..9], [
        user.clone(),
        json!({ "object": { "id": opt(json!("string")), "name": opt(json!("string")), "about": opt(about.clone()) } }),
        json!({ "object": { "id": "string" } }),
        json!({ "object": { "id": "string", "name": "string" } }),
        user.clone(),
        json!({ "object": { "id": "string", "name": "string", "about": about, "extra": "boolean" } }),
        json!({ "object": { "id": "string", "name": "string", "about": about, "level": "number" } }),
        json!({ "array": tag }),
        json!({ "tuple": ["number"], "rest": tag }),
    ]);
    assert_eq!(checks[10], json!({ "object": { "id": "string", "name": "string" } }));
    assert!(p.iter().all(|p| p.unchecked.is_empty()), "{p:?}");
    // A type that is used twice in one parameter is written down once.
    let p = params("interface Line { sku: string; quantity: number; price: number; note?: string; gift: boolean }\nexport async function f(o: { first: Line; rest: Line[] })");
    assert_eq!(p[0].check, json!({ "object": { "first": { "ref": "Line" }, "rest": { "array": { "ref": "Line" } } } }));
    assert_eq!(p[0].defs["Line"]["object"]["sku"], json!("string"));
}

#[test]
fn a_type_that_a_file_keeps_to_itself_is_not_taken_for_an_exported_one() {
    use serde_json::json;
    let r = params_with(
        "import type { Options, Hidden, Ambient, Listed, Unlisted } from './types';\nexport async function f(o: Options, h: Hidden, a: Ambient, l: Listed, u: Unlisted)",
        &[
            ("types.ts", "export * from './order'; export * from './product'; export * from './ambient.d.ts'; export * from './listed.d.ts';",
                &[("./order", "order.ts"), ("./product", "product.ts"), ("./ambient.d.ts", "ambient.d.ts"), ("./listed.d.ts", "listed.d.ts")]),
            ("order.ts", "interface Options { gift: boolean }\ninterface Hidden { h: 1 }\nexport type Order = { options: Options }", &[]),
            ("product.ts", "export interface Options { colour: string }", &[]),
            // Without `export {}`, a .d.ts exports all it declares.
            ("ambient.d.ts", "interface Ambient { a: string }", &[]),
            ("listed.d.ts", "interface Listed { l: string }\ninterface Unlisted { u: string }\nexport { Listed };", &[]),
        ],
    );
    let p = &r.rpc[0].params;
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        json!({ "object": { "colour": "string" } }),
        json!("any"),
        json!({ "object": { "a": "string" } }),
        json!({ "object": { "l": "string" } }),
        json!("any"),
    ]);
    assert_eq!(p[1].unchecked, ["Hidden"]);
    assert_eq!(p[4].unchecked, ["Unlisted"]);
}

#[test]
fn a_field_that_is_narrowed_with_and_keeps_the_narrower_check() {
    use serde_json::json;
    let p = params(
        r#"interface User { id: string; role: 'user' | 'admin' }
type SignUp = User & { role: 'user' };
export async function f(a: SignUp, b: { id: string } & { id: 'a' | 'b' }, c: { id?: string } & { id: string },
    d: 'x' | (string & {}), e: { n: 1 | 2 | 3 } & { n: 2 | 3 } & { n: number })"#,
    );
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        json!({ "object": { "id": "string", "role": { "literal": "user" } } }),
        json!({ "object": { "id": { "union": [{ "literal": "a" }, { "literal": "b" }] } } }),
        json!({ "object": { "id": "string" } }),
        json!({ "union": [{ "literal": "x" }, "string"] }),
        json!({ "object": { "n": { "union": [{ "literal": 2 }, { "literal": 3 }] } } }),
    ]);
    assert!(p.iter().all(|p| p.unchecked.is_empty()));
}

#[test]
fn an_empty_type_next_to_fields_adds_nothing_and_takes_nothing_away() {
    use serde_json::json;
    let p = params(
        r#"interface Base {}
interface Order extends Base { id: string }
type With<T = {}> = { id: string } & T;
export async function f(a: Order, b: { id: string } & {}, c: With, d: Base, e: { inner: {} }[],
    g: Record<string | number, boolean>)"#,
    );
    let order = json!({ "object": { "id": "string" } });
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        order.clone(),
        order.clone(),
        order,
        // Alone, it takes every value but null.
        json!("any"),
        json!({ "array": { "object": { "inner": "any" } } }),
        json!({ "record": "boolean" }),
    ]);
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked, ["", "", "", "{}", "{}", ""]);
}

#[test]
fn a_declaration_file_that_exports_from_elsewhere_keeps_the_rest_to_itself() {
    use serde_json::json;
    // What `tsc` writes: no `export {}`, and `Options` is still private.
    let r = params_with(
        "import type { Options, Order } from 'pkg';\nexport async function f(o: Options, r: Order)",
        &[
            ("pkg.d.ts", "interface Options { gift: boolean }\nexport interface Order { o: Options }\nexport * from './b';", &[("./b", "b.d.ts")]),
            ("b.d.ts", "export interface Options { colour: string }", &[]),
        ],
    );
    let p = &r.rpc[0].params;
    assert_eq!(p[0].check, json!({ "object": { "colour": "string" } }));
    assert_eq!(p[1].check, json!({ "object": { "o": { "object": { "gift": "boolean" } } } }));
    for from in ["export { X } from './b';", "export default Order;"] {
        let r = params_with(
            "import type { Options } from 'pkg';\nexport async function f(o: Options)",
            &[
                ("pkg.d.ts", &format!("interface Options {{ gift: boolean }}\ninterface Order {{ o: Options }}\n{from}"), &[("./b", "b.d.ts")]),
                ("b.d.ts", "export interface X { colour: string }", &[]),
            ],
        );
        assert_eq!(r.rpc[0].params[0].unchecked, ["Options"], "{from}");
    }
}

#[test]
fn a_renamed_import_is_not_taken_for_another_type_of_that_name() {
    use serde_json::json;
    let r = params_with(
        "import type { User as Account } from './types';\nexport async function f(a: Account)",
        &[("types.ts", "export interface User { id: string; account: Account }\ninterface Account { plan: 'free' | 'pro' }", &[])],
    );
    let p = &r.rpc[0].params[0];
    let plan = json!({ "union": [{ "literal": "free" }, { "literal": "pro" }] });
    assert_eq!(p.check, json!({ "object": { "id": "string", "account": { "object": { "plan": plan } } } }));
    assert!(p.defs.is_empty() && p.unchecked.is_empty());
}

#[test]
fn types_that_go_round_in_a_circle_end() {
    // Two types that contain themselves, put together.
    let p = params("type Tree = { kids: Tree[]; id: string };\ntype Extra = { kids: Extra[]; meta: string };\nexport async function f(x: Tree & Extra)");
    assert!(p[0].unchecked.is_empty());
    // Not TypeScript, but what a file looks like halfway through an edit.
    params("type A = B;\ntype B = A;\nexport async function f(x: Partial<A>)");
    let r = params_with(
        "import type { X } from './types';\nexport async function f(a: X)",
        &[
            ("types.ts", "import { X } from './b'; export { X };", &[("./b", "b.ts")]),
            ("b.ts", "import { X } from './types'; export { X };", &[("./types", "types.ts")]),
        ],
    );
    assert_eq!(r.rpc[0].params[0].unchecked, ["X"]);
}

#[test]
fn where_typescript_lets_more_through_than_the_text_says_the_check_gives_way() {
    use serde_json::json;
    let p = params(
        r#"
interface Empty {}
type Box<T = {}> = { value: T };
enum Flags { A = 1, B = 2, C = 1 << 2 }
enum Mixed { On = 'on', Count = 3 }
enum Base { A = 'a' }
enum Worked { X = Base.A, Y = 'a' + 'b' }
class Account { id = ''; secret = '' }
interface Account { name: string }
type Item = { mine: true };
export async function f<Item, Other>(
    a: { user: { id: string }; tags: { a: string }[] } & { user: { name: string }; tags: { b: number }[] },
    b: {}, c: Empty, d: Box, e: Flags, g: Mixed, h: Account, i: Item, j: Other[],
    k: Record<'a' | 'b', number>, l: Record<string, number>, m: Record<Mixed, number>, n: `id-${string}`,
    o: { a: string } & { a: number }, q: Partial<Record<'x', string>>, r: Worked)"#,
    );
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        json!({ "object": {
            "user": { "object": { "id": "string", "name": "string" } },
            "tags": { "array": { "object": { "a": "string", "b": "number" } } },
        } }),
        json!("any"),
        json!("any"),
        json!({ "object": { "value": "any" } }),
        json!("number"),
        json!({ "union": [{ "literal": "on" }, "number"] }),
        json!("any"),
        json!("any"),
        json!({ "array": "any" }),
        json!({ "object": { "a": "number", "b": "number" } }),
        json!({ "record": "number" }),
        json!({ "record": "number" }),
        json!("string"),
        json!({ "object": { "a": "any" } }),
        json!({ "object": { "x": { "union": ["string", "undefined"] } } }),
        json!("any"),
    ]);
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked, [
        "", "{}", "{}", "{}", "", "", "Account", "Item", "Other", "", "",
        "Record with keys the compiler can't list (any key passes)",
        "a template literal type (any text passes)",
        "a type made with &", "", "Worked",
    ]);
}

#[test]
fn interfaces_of_one_name_are_one_type() {
    let p = params(
        r#"
interface A { x: string }
interface A { y: number }
export async function f(a: A)"#,
    );
    assert_eq!(p[0].check, serde_json::json!({ "object": { "x": "string", "y": "number" } }));
}

#[test]
fn generic_types_tuples_and_types_that_contain_themselves_are_checked() {
    use serde_json::json;
    let p = params(
        r#"
type Box<T> = { value: T };
interface Page<T, N = number> { items: T[]; next?: N }
type Pair<T> = Box<Box<T>>;
interface Tree { value: string; kids: Tree[] }
type List<T> = { head: T; tail?: List<T> };
type Json = string | number | Json[] | { [key: string]: Json };
type Grow<T> = { next: Grow<T[]> };
export async function f(a: Box<number>, b: Page<string>, c: Pair<'x'>, d: [number, string], e: [id: number, note?: string, ...tags: string[]],
    g: Tree, h: List<number>, i: Json, j: Box, k: readonly [Tree], l: Grow<string>, m: Partial<Tree>)"#,
    );
    let opt = |c: serde_json::Value| json!({ "union": [c, "undefined"] });
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    let tree = json!({ "object": { "value": "string", "kids": { "array": { "ref": "Tree" } } } });
    let list = json!({ "object": { "head": "number", "tail": opt(json!({ "ref": "List" })) } });
    let json_type = json!({ "union": ["string", "number", { "array": { "ref": "Json" } }, { "record": { "ref": "Json" } }] });
    assert_eq!(checks[..10], [
        json!({ "object": { "value": "number" } }),
        json!({ "object": { "items": { "array": "string" }, "next": opt(json!("number")) } }),
        json!({ "object": { "value": { "object": { "value": { "literal": "x" } } } } }),
        json!({ "tuple": ["number", "string"] }),
        json!({ "tuple": ["number", opt(json!("string"))], "rest": "string" }),
        // Short enough to be written out; what it contains is referred to.
        tree.clone(),
        list.clone(),
        json_type.clone(),
        json!("any"),
        json!({ "tuple": [tree] }),
    ]);
    assert_eq!(json!(p[5].defs), json!({ "Tree": tree }));
    assert_eq!(json!(p[6].defs), json!({ "List": list }));
    assert_eq!(json!(p[7].defs), json!({ "Json": json_type }));
    assert!(p[0].defs.is_empty());
    // Partial only changes the outer fields.
    assert_eq!(checks[11], json!({ "object": { "value": opt(json!("string")), "kids": opt(json!({ "array": { "ref": "Tree" } })) } }));
    assert_eq!(json!(p[11].defs), json!({ "Tree": tree }));
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked[8..], ["Box", "", "Grow", ""]);
    assert!(unchecked[..8].iter().all(String::is_empty), "{unchecked:?}");
}

#[test]
fn a_server_function_has_to_return_a_promise() {
    for f in [
        "export function getUser(id: string) { return process.env.X + id; }",
        "export const getUser = (id: string) => process.env.X + id;",
        "function getUser(id: string): string { return process.env.X + id; }",
    ] {
        let e = error(&format!("{f}\n{BUTTON}"));
        assert!(e.contains("line 1") && e.contains("`getUser`") && e.contains("`async`"), "{e}");
    }
    let e = error("export async function* getUser(id: string) { yield process.env.X; }");
    assert!(e.contains("generator"), "{e}");
}

#[test]
fn functions_that_return_a_promise_or_stay_on_the_server_are_fine() {
    let r = slice(
        r#"
function sign(id: string) { return process.env.JWT + id; }
function* pages() { yield process.env.X; }
export async function a(id: string) { return sign(id) + [...pages()]; }
export function b(): Promise<string> { return a(process.env.X!); }
export const c = (): Promise<string> => a(process.env.X!);
export function shared(n: number) { return n * 2; }
"#,
    );
    let names: Vec<_> = r.rpc.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(names, ["a", "b", "c"]);
    assert!(r.client_js.contains("n * 2"));
}

#[test]
fn types_made_from_other_types_are_checked() {
    let p = params(
        r#"
interface User { id: number; name: string; role: 'user' | 'admin'; bio?: string }
interface Staff extends User, Dated { desk: string }
type Dated = { since: number };
enum Size { S, M = 5, L }
enum Mode { On = 'on', Off = 'off' }
type Keys = 'id' | 'role';
export async function f(a: Partial<Omit<User, Keys>>, b: Pick<User, 'id'> & { note: string }, c: Staff,
    d: Required<Pick<User, 'bio'>>, e: Size, g: Mode, h: Readonly<Partial<Dated>>, i: Keys & string, j: Pick<Imported, 'a'>, k: Omit<User, K>)"#,
    );
    use serde_json::json;
    let opt = |c: &str| json!({ "union": [c, "undefined"] });
    let role = json!({ "union": [{ "literal": "user" }, { "literal": "admin" }] });
    let lit = |v: serde_json::Value| json!({ "literal": v });
    let checks: Vec<_> = p.iter().map(|p| p.check.clone()).collect();
    assert_eq!(checks, [
        json!({ "object": { "name": opt("string"), "bio": opt("string") } }),
        json!({ "object": { "id": "number", "note": "string" } }),
        json!({ "object": { "id": "number", "name": "string", "role": role, "bio": opt("string"), "since": "number", "desk": "string" } }),
        json!({ "object": { "bio": "string" } }),
        // Any number fits a number enum: `Size.S | Size.M` is none of its members.
        json!("number"),
        json!({ "union": [lit(json!("on")), lit(json!("off"))] }),
        json!({ "object": { "since": opt("number") } }),
        // The narrower side of `&`.
        json!({ "union": [lit(json!("id")), lit(json!("role"))] }),
        json!("any"),
        json!("any"),
    ]);
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked[8..], ["Imported", "K,Omit"]);
    assert!(unchecked[..8].iter().all(String::is_empty), "{unchecked:?}");
}

// --- checks that run in the browser ----------------------------------------

fn calls(source: &str, names: &[&str]) -> ServerImport {
    ServerImport { calls: true, ..known(source, Some(names)) }
}

fn from_two_files(body: &str) -> Result<SliceResult, String> {
    let imports = "import { me, saveDraft, closeAccount, requireAdmin } from './api.blazefw';\nimport * as api from './more.blazefw';\n";
    Transformer::transform_with(
        &format!("{imports}{body}"),
        &[calls("./api.blazefw", &["me", "saveDraft", "closeAccount", "requireAdmin"]), calls("./more.blazefw", &["me", "wipe"])],
    )
    .map_err(|e| e.to_string())
}

#[test]
fn a_check_that_a_visitor_can_skip_stops_the_build() {
    for (body, next) in [
        ("const u = await me(); if (u?.role !== 'admin') throw new Error('Admins only'); return closeAccount(id);", "closeAccount"),
        ("const { role } = (await me())!; if (role === 'admin') { await closeAccount(id); }", "closeAccount"),
        ("if (!(await me()).admin) return; await closeAccount(id);", "closeAccount"),
        ("let u; u = await me(); const ok = u.role === 'admin'; return ok ? closeAccount(id) : null;", "closeAccount"),
        ("const u = await me(); u.admin && (await closeAccount(id));", "closeAccount"),
        ("const u = await me(); switch (u.role) { case 'admin': await closeAccount(id); }", "closeAccount"),
        ("await requireAdmin(); return closeAccount(id);", "closeAccount"),
        ("await check(); return closeAccount(id);", "closeAccount"),
        ("const u = await api.me(); if (!u) throw 1; return api.wipe(id);", "wipe"),
    ] {
        let helper = "async function check() { if (!(await me()).admin) throw new Error('no'); }";
        let e = from_two_files(&format!("{helper}\nexport async function adminClose(id: number) {{ {body} }}"))
            .expect_err(body);
        assert!(e.contains("line 4") && e.contains("`adminClose` runs in the browser") && e.contains(&format!("call `{next}` directly")), "{body}: {e}");
    }
    // In one file
    let e = error("export async function me() { return process.env.X; }\nexport async function del(id: string) { return process.env.Y + id; }\nexport const adminDel = async (id: string) => { if (await me()) return del(id); };");
    assert!(e.contains("line 3") && e.contains("`adminDel`"), "{e}");
}

#[test]
fn ordinary_wrappers_of_server_functions_are_left_alone() {
    for body in [
        "export async function save(t: string) { if (!t.trim()) throw new Error('Write something'); return saveDraft(t); }",
        "export async function save(t: string) { await saveDraft(t); return me(); }",
        "export async function save(t: string) { const r = await saveDraft(t); if (!r.ok) throw new Error(r.error); return r; }",
        "export async function both() { const [a, b] = await Promise.all([me(), saveDraft('')]); return a && b; }",
        "export async function shadow(me: () => boolean) { if (me()) return saveDraft('x'); }",
        // A page asks and decides, and a function that uses the page is plainly browser code.
        "export function Page() { const go = async () => { const u = await me(); if (u.admin) await closeAccount(1); }; return <button onClick={go}>x</button>; }",
        "export async function close() { const u = await me(); if (!u.admin) return window.alert('no'); await closeAccount(1); }",
    ] {
        let r = from_two_files(body);
        assert!(r.is_ok(), "{body}: {}", r.unwrap_err());
    }
    // Server code of its own: it does run on the server.
    let r = from_two_files("export async function adminClose(id: number) { const u = await me(); if (process.env.LOCKED || !u) throw 1; return closeAccount(id); }").unwrap();
    assert_hidden(&r.client_js, &["LOCKED"]);
}

#[test]
fn a_file_tells_which_of_its_exports_call_the_server() {
    let r = from_two_files("export { me as whoami } from './api.blazefw';\nexport async function a() { return process.env.X; }\nexport const n = 1;\nexport function Page() { return <p onClick={() => a()}>x</p>; }").unwrap();
    assert_eq!(r.calls, ["a", "whoami"]);
}

#[test]
fn exported_functions_that_go_to_the_browser_whole_are_listed() {
    let r = slice(
        r#"
const KEY = 'abc';
export async function discount(code: string) { return code === KEY; }
export const list = async () => fetch('/x');
export async function onServer() { return process.env.X; }
export async function plainlyBrowser() { return window.name; }
export function sync() { return 1; }
async function hidden() { return KEY; }
export function Page() { return <button onClick={() => hidden()}>x</button>; }
"#,
    );
    assert_eq!(r.browser_functions, ["discount", "list"]);
    let r = slice("export async function f(a: string): Promise<string>;\nexport async function f(a: any) { return process.env.X + a; }\nexport async function g(a: string): Promise<string>;\nexport async function g(a: any) { return a; }");
    assert_eq!(r.browser_functions, ["g"]);
}

// --- code that calls out ---------------------------------------------------

fn outside(source: &str, names: Option<&[&str]>, outside: Outside) -> ServerImport {
    ServerImport { outside: Some(outside), ..known(source, names) }
}

/// Next to `./pay` (a `fetch` with a key), `./http` (passes on what it is given)
/// and the package `openai`.
fn calls_out(source: &str) -> Result<SliceResult, String> {
    let hints = [
        outside("./pay", Some(&["pay"]), Outside::Fetch),
        outside("./http", Some(&["getJson"]), Outside::Given),
        outside("./routes", Some(&["API", "routes", "userUrl"]), Outside::Address),
        outside("openai", None, Outside::Package { package: "openai".into() }),
    ];
    Transformer::transform_with(source, &hints).map_err(|e| e.to_string())
}

#[test]
fn a_fetch_that_doesnt_say_where_it_runs_stops_the_build() {
    let key = "const KEY = 'live_abc123';\n";
    for src in [
        "export async function a(n: number) { return fetch('https://pay.test/' + n, { headers: { authorization: KEY } }); }",
        // A webhook's address is the key, so no address elsewhere is let through.
        "export async function a() { return fetch('https://hooks.test/services/T0/B0/x', { method: 'POST' }); }",
        "export const a = () => fetch('https://x.test').then((r) => r.json());",
        "export default async () => fetch('https://x.test');",
        "async function a() { return fetch('https://x.test'); }\nexport { a };",
        "async function a() { return fetch('https://x.test'); }\nexport function P() { return <p onClick={() => a()}>x</p>; }",
        "export const api = { a: async () => fetch('https://x.test') };",
        "export class Api { async a() { return fetch('https://x.test'); } }",
        "const cache = (f: any) => f;\nexport const a = cache(async () => fetch('https://x.test'));",
        "export async function a() { return globalThis.fetch('https://x.test'); }",
        "export async function a() { return (globalThis as any)['fe' + 'tch']('https://x.test'); }",
        "const { fetch: f } = globalThis;\nexport async function a() { return f('https://x.test'); }",
        "export async function a() { const f = fetch; return f('https://x.test'); }",
        "export async function a() { return fetch.call(null, 'https://x.test'); }",
        "export async function a() { return fetch?.('https://x.test'); }",
        "export function a() { return new WebSocket('wss://x.test?token=1'); }",
        "export async function a() { return fetch('//x.test/abc'); }",
        "export async function a() { return fetch('/\\\\x.test/abc'); }",
        "export async function a() { return fetch(import.meta.env.VITE_URL + '/x'); }",
        // The address is given, the key isn't.
        "export async function a(url: string) { return fetch(url, { headers: { authorization: KEY } }); }",
        "export async function a(url: string) { return fetch(url, { headers: { authorization: 'ab' + 'cd' } }); }",
        "const get = (url: string, o?: any) => fetch(url, o);\nexport async function a() { return get('https://x.test'); }",
        "const get = (url: string, o?: any) => fetch(url, o);\nexport async function a() { return get('/x', { headers: { authorization: KEY } }); }",
        // The site's own address, with a key for the proxy behind it.
        "export async function a() { return fetch('/pay', { headers: { Authorization: `Bearer ${KEY}` } }); }",
        "const init = { headers: { 'x-api-key': 'abcdef123456' } };\nexport async function a() { return fetch('/pay', init); }",
        "export async function a() { const k = 'abc123def'; return fetch('/pay', { headers: { authorization: k } }); }",
        "export async function a() { return fetch('/pay?api_key=abc'); }",
        // Through other files.
        "import { pay } from './pay';\nexport async function a() { return pay(1); }",
        "import * as p from './pay';\nexport async function a() { return p.pay(1); }",
        "export async function a() { const { pay } = await import('./pay'); return pay(1); }",
        "import { getJson } from './http';\nexport async function a() { return getJson('https://x.test'); }",
        "export { pay as a } from './pay';",
        "export * from './pay';",
        "import { pay } from './pay';\nexport { pay };",
        "import { pay } from './pay';\nexport default pay;",
        // Functions that call each other, from any of them.
        "const call = async (p: string): Promise<any> => { const r = await fetch('https://x.test' + p, { headers: { authorization: KEY } }); if (r.status === 401) { await login(); return call(p); } return r; };\nconst login = () => call('/login');\nexport const signIn = async () => login();",
        "export async function a() { const get = (u: string) => fetch(u); return get('https://x.test'); }",
        "const urls = ['https://x.test/abc'];\nexport async function a() { for (const u of urls) await fetch(u); }",
        "export async function a(url: string) { return fetch(url + '?key=' + KEY); }",
        "enum Keys { Pay = 'live_abc123' }\nexport async function a(url: string) { return fetch(url, { headers: { authorization: Keys.Pay } }); }",
        "const headers = new Headers();\nheaders.set('Authorization', KEY);\nexport async function a(url: string) { return fetch(url, { headers }); }",
        "import { getJson } from './http';\nimport { KEY as K } from './keys';\nexport async function a() { return getJson('/x', { headers: { 'X-Internal': K } }); }",
        "export async function a(c: any) { c.useVersion('2'); return fetch('https://x.test'); }",
        // Filled later.
        "const api: any = {};\napi.a = async () => fetch('https://x.test');\nexport { api };",
        "let cfg = { base: '' };\nexport function configure(c: any) { cfg = c; }\nexport const a = (p: string) => fetch(cfg.base + p);",
        "let k = '';\nk = 'live_abc123';\nexport async function a() { return fetch('/pay', { headers: { authorization: k } }); }",
        "const urls = ['https://x.test/abc'];\nexport async function a() { return Promise.all(urls.map(fetch)); }",
    ] {
        let e = calls_out(&format!("{key}{src}")).err().unwrap_or_else(|| panic!("built: {src}"));
        assert!(e.contains("works in the browser and on the server"), "{src}\n{e}");
        assert!(e.contains("process.env") && e.contains("For the browser: "), "{src}\n{e}");
    }
}

#[test]
fn a_fetch_that_can_hold_no_key_or_says_where_it_runs_is_left_alone() {
    for src in [
        "export async function a() { return (await fetch('/api/me')).json(); }",
        "export async function a(id: number) { return fetch(`/api/v2/users/${id}`); }",
        "export async function a() { return fetch('data/list.json'); }",
        "const BASE = '/api';\nexport async function a(id: number) { return fetch(`${BASE}/users/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }); }",
        "export async function a(token: string) { return fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } }); }",
        "export async function login(email: string, password: string) { return fetch('/api/login', { method: 'POST', credentials: 'include', body: JSON.stringify({ email, password: password }) }); }",
        "export const fetcher = (url: string) => fetch(url).then((r) => r.json());",
        "export async function get(url: string, init?: RequestInit) { const r = await fetch(url, init); if (!r.ok) throw new Error('Request failed: ' + r.status); return r.json(); }",
        "const api = (path: string) => fetch('/api/' + path);\nexport async function a() { return api('users'); }",
        "import { getJson } from './http';\nexport async function a() { return getJson('/api/me'); }",
        "import { getToken } from './auth';\nexport async function me() { return (await fetch('/api/me', { headers: { Authorization: `Bearer ${getToken()}` } })).json(); }",
        "import { ApiError, schema } from './errors';\nconst JSON_HEADERS = { 'Content-Type': 'application/json' };\nexport async function login(email: string, password: string) { const r = await fetch('/api/login', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ email, password }) }); if (!r.ok) throw new ApiError(`HTTP ${r.status} for login2024`); return schema.parse(await r.json()); }",
        "import { log } from './log';\nexport async function upload(file: File) { const { url } = await (await fetch('/api/upload-url')).json(); log('uploading-v2024a'); await fetch(url, { method: 'PUT', body: file }); }",
        "import { SIZE } from './c';\nexport async function a() { const url = `/api/items?size=${SIZE}`; return fetch(url); }",
        "export async function a(q: string) { const params = new URLSearchParams({ q, per: '1000' }); return fetch('/api/items?' + params); }",
        "export async function a(lang: string) { return fetch(`${import.meta.env.BASE_URL}locales/${lang}.json`); }",
        "export async function a() { return fetch(new URL('./data.json', import.meta.url)); }",
        "export async function a(code: string, password: string) { return fetch('/api/oauth2/2fa', { method: 'POST', body: JSON.stringify({ code, password: password, max_tokens: 1000 }) }); }",
        "const routes = { me: '/api/me' };\nconst userUrl = (id: number) => `/api/users/${id}`;\nexport async function a() { return [await fetch(routes.me), await fetch(userUrl(1))]; }",
        "import { API, routes, userUrl } from './routes';\nexport async function a() { return [await fetch(`${API}/me`), await fetch(routes.me), await fetch(userUrl(1))]; }",
        "import { enc } from './enc';\nexport function send(ws: WebSocket, msg: unknown) { if (ws.readyState === WebSocket.OPEN) ws.send(enc(msg)); }",
        "async function call(path: string): Promise<any> { const r = await fetch('/api' + path); return r.ok ? r.json() : call(path + '?again'); }\nexport async function a() { return call('/me'); }",
        "let token = '';\nexport function setToken(t: string) { token = t; }\nexport async function a() { return fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } }); }",
        "export { format } from './pay';\nexport { getJson } from './http';",
        "export async function load({ fetch }: any) { return fetch('https://x.test'); }",
        "export async function a() { return window.fetch('https://x.test'); }",
        "export async function a() { return self.fetch('https://x.test'); }",
        "globalThis.cache ??= {};\nexport async function a() { return globalThis.crypto.randomUUID(); }",
        "export const can = typeof fetch === 'function';",
        // Components run in the browser.
        "export function P() { return <p onClick={() => fetch('https://x.test')}>x</p>; }",
        "import { useEffect } from 'react';\nexport function useX() { useEffect(() => { fetch('https://x.test'); }, []); }",
        // Another name of the same file.
        "import * as p from './pay';\nexport async function a(n: number) { return p.format(n); }",
        "export async function a(n: number): Promise<number> { return n ? b(n - 1) : 0; }\nexport async function b(n: number): Promise<number> { return a(n); }",
    ] {
        if let Err(e) = calls_out(src) {
            panic!("refused: {src}\n{e}");
        }
    }
}

#[test]
fn a_helper_that_only_server_functions_use_may_fetch() {
    let r = slice(
        "const KEY = 'live_abc';\nconst post = (url: string) => fetch(url, { headers: { authorization: KEY } });\nexport async function a() { return post(process.env.PAY_URL!); }",
    );
    assert_hidden(&r.client_js, &["live_abc", "post"]);
}

#[test]
fn a_package_that_calls_out_counts_in_what_looks_like_a_server_function() {
    let client = "import OpenAI from 'openai';\nconst ai = new OpenAI({ apiKey: 'live_abc' });\n";
    let ask = "async function ask(q: string) { return ai.chat(q); }";
    let button = "export function P() { return <p onClick={() => ask('x')}>x</p>; }";
    for src in [
        format!("{client}export {ask}"),
        format!("{client}export function P() {{ return <p onClick={{() => ai.chat('x')}}>x</p>; }}"),
        format!("import OpenAI from 'openai';\nconst ai = new OpenAI();\nexport const api = {{ {} }};", ask.replace("async function ask", "async ask")),
        format!("{client}{ask}\n{button}"),
        format!("{client}const cache = (f: any) => f;\nexport const ask = cache(async (q: string) => ai.chat(q));"),
        format!("{client}const ask = (q: string) => ai.chat(q);\n{button}"),
        "import OpenAI from 'openai';\nexport const ask = new OpenAI({ apiKey: 'live_abc' });".into(),
        "export async function ask(q: string) { const { default: AI } = await import('openai'); return new AI({ apiKey: 'x' }).chat(q); }".into(),
    ] {
        let e = calls_out(&src).err().unwrap_or_else(|| panic!("built: {src}"));
        assert!(e.contains("calls out through \"openai\"") && e.contains("packages.browser"), "{e}");
    }
    for src in [
        "import OpenAI from 'openai';\nexport const ai = new OpenAI({ dangerouslyAllowBrowser: true });".to_string(),
        "import OpenAI from 'openai';\nexport async function a() { return OpenAI.get('/api/me'); }".into(),
        "import OpenAI from 'openai';\nexport const api = OpenAI.create({ baseURL: '/api' });\nexport async function a() { return api.get('/me'); }".into(),
        "import type OpenAI from 'openai';\nexport async function a(ai: OpenAI) { return ai; }".into(),
        "import OpenAI from 'openai';\nconst ai = new OpenAI({ dangerouslyAllowBrowser: true });\nexport function P() { return <p onClick={() => ai.chat('x')}>x</p>; }".into(),
    ] {
        calls_out(&src).unwrap_or_else(|e| panic!("refused: {src}\n{e}"));
    }
}

#[test]
fn the_message_names_the_function_the_line_and_the_ways_out() {
    let e = calls_out("import { pay } from './pay';\n\nexport async function charge(n: number) {\n  const r = await pay(n);\n  return r.status;\n}").unwrap_err();
    assert!(e.contains("line 4: `charge` calls out through `pay` from \"./pay\"."), "{e}");
    assert!(e.contains("write `window.fetch` instead of `fetch`"), "{e}");
    let e = calls_out("export const open = () => new WebSocket('wss://x.test');").unwrap_err();
    assert!(e.contains("`open` uses `WebSocket`") && e.contains("`window.WebSocket`"), "{e}");
    let e = calls_out("export const api = { a: () => fetch('https://x.test') };").unwrap_err();
    assert!(e.contains("write each one as `export async function`"), "{e}");
    let e = calls_out("import { pay } from './pay';\nexport { pay as refund };").unwrap_err();
    assert!(e.contains("line 2: `refund` comes from \"./pay\"") && e.contains("export an async function of this file"), "{e}");
    let e = calls_out("fetch('https://x.test/ping');").unwrap_err();
    assert!(e.contains("in an exported async function"), "{e}");
    let e = calls_out("export const post = () => fetch('https://x.test');\nexport async function a() { return post() + process.env.X; }").unwrap_err();
    assert!(e.contains("If only server functions use it, don't export it."), "{e}");
}

#[test]
fn an_ordinary_file_tells_how_its_exports_call_out() {
    let how = |src: &str, hints: &[ServerImport]| -> Vec<(String, Outside)> {
        let found = analyze(src, hints).unwrap().outside;
        found.into_iter().map(|o| (o.name, o.outside)).collect()
    };
    let package = || Outside::Package { package: "openai".into() };
    assert_eq!(
        how("const K = 'abc1';\nexport const pay = () => fetch('https://x.test', { headers: { K } });\nexport const get = (u: string) => fetch(u);\nexport const me = () => get('/api/me');\nexport const format = (n: number) => n;\nexport const inPage = () => window.fetch('https://x.test');\nexport { pay as go };\nexport default pay;\nexport const API = '/api';\nexport const user = (id: number) => `${API}/users/${id}`;\nexport const size = 10;", &[]),
        [
            ("pay".into(), Outside::Fetch),
            ("get".into(), Outside::Given),
            ("me".into(), Outside::Own),
            ("go".into(), Outside::Fetch),
            ("default".into(), Outside::Fetch),
            ("API".into(), Outside::Address),
            ("user".into(), Outside::Address),
        ]
    );
    assert_eq!(
        how(
            "export { pay as go } from './a';\nexport * from './a';\nexport * as a from './a';\nexport * from 'openai';",
            &[outside("./a", Some(&["pay"]), Outside::Fetch), outside("openai", None, package())],
        ),
        [("go".into(), Outside::Fetch), ("pay".into(), Outside::Fetch), ("a".into(), Outside::Fetch), ("*".into(), package())]
    );
    // Reads the environment, so it is server code and nothing is unclear.
    assert_eq!(how("export const pay = () => fetch('https://x.test', { headers: { k: process.env.K! } });", &[]), []);
}

// --- messages --------------------------------------------------------------

#[test]
fn every_kind_of_component_that_uses_server_code_gets_the_same_message() {
    for c in [
        "export class P extends React.Component { render() { return <p>{process.env.X}</p>; } }",
        "export default class extends Component { render() { return <p>{process.env.X}</p>; } }",
        "export const P = memo(() => <p>{process.env.X}</p>);",
        "export const P = React.forwardRef((props, ref) => <p ref={ref}>{process.env.X}</p>);",
    ] {
        let e = error(c);
        assert!(e.contains("uses server code directly") && e.contains("components run in the browser"), "{c}: {e}");
    }
    slice("export const mail = <p>{process.env.X}</p>;"); // markup for the server's own use
}

#[test]
fn an_object_of_functions_is_named_when_it_brings_server_code_along() {
    let e = error("function q(s: string) { return process.env.DB + s; }\nexport const api = { list: () => q('all') };");
    assert!(e.contains("line 2: `api` goes to the browser and uses `q`") && !e.contains("Make it `async`"), "{e}");
}

#[test]
fn two_types_that_contain_themselves_are_joined_once() {
    use serde_json::json;
    let started = std::time::Instant::now();
    let p = params(
        r#"
interface Tree { v: string; kids: Tree[]; links: Tree[] }
interface Extra { note: string; kids: Extra[]; links: Extra[] }
export async function f(a: Tree & Extra)"#,
    );
    assert!(started.elapsed().as_secs() < 2, "each field was joined again");
    let list = json!({ "array": { "ref": "Tree & Extra" } });
    let joined = json!({ "object": { "v": "string", "note": "string", "kids": list, "links": list } });
    assert_eq!(p[0].defs["Tree & Extra"], joined);
    assert_eq!(p[0].unchecked, Vec::<String>::new());
    // Each one's lists hold the other.
    let p = params(
        r#"
interface A { a: string; kids: B[]; links: B[] }
interface B { b: string; kids: A[]; links: A[] }
export async function f(a: A & B)"#,
    );
    assert!(started.elapsed().as_secs() < 2, "each field was joined again");
    assert_eq!(p[0].unchecked, Vec::<String>::new());
}

#[test]
fn a_renamed_class_is_not_taken_for_another_type_of_that_name() {
    let r = params_with(
        "import type { Order, User as Account } from './types';\nexport async function f(a: { o: Order; a: Account })",
        &[(
            "types.ts",
            "export class User { id = '' }\nexport interface Account { no: number; first: string; second: string; third: string; fourth: string }\nexport interface Order { account: Account }",
            &[],
        )],
    );
    assert_eq!(r.rpc[0].params[0].check["object"]["a"], "any");
    assert_eq!(r.rpc[0].params[0].unchecked, ["User"]);
}
