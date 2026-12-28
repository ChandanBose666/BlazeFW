//! What reaches the browser. Each source below is a file someone could
//! plausibly write; the assertions are about the bundle text, because that is
//! what a visitor can read.

use compiler::slicer::{analyze, ServerImport, SliceResult, Transformer};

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
    let hint = ServerImport { source: "stripe".into(), names: None, browser: true, calls: false };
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
interface Tree { value: string; kids: Tree[] }
interface Child extends Order { a: string }
export async function f(o: Order, when: Date, t: Tree, c: Child, x, y: any, z: { order: Order; id: string }, n: Partial<Tree>)"#,
    );
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked, ["Order", "Date", "Tree", "Order", "no type", "any", "Order", "Tree"]);
    assert_eq!(p[6].check, serde_json::json!({ "object": { "order": "any", "id": "string" } }));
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
        json!({ "union": [lit(json!(0)), lit(json!(5)), lit(json!(6))] }),
        json!({ "union": [lit(json!("on")), lit(json!("off"))] }),
        json!({ "object": { "since": opt("number") } }),
        json!("any"),
        json!("any"),
        json!("any"),
    ]);
    let unchecked: Vec<_> = p.iter().map(|p| p.unchecked.join(",")).collect();
    assert_eq!(unchecked[7..], ["a type made with &", "Imported", "K,Omit"]);
    assert!(unchecked[..7].iter().all(String::is_empty), "{unchecked:?}");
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
export async function refund(id: number) { return fetch('https://pay.test/' + id, { headers: { authorization: KEY } }); }
export const list = async () => fetch('/x');
export async function onServer() { return process.env.X; }
export async function plainlyBrowser() { return window.name; }
export function sync() { return 1; }
async function hidden() { return KEY; }
export function Page() { return <button onClick={() => hidden()}>x</button>; }
"#,
    );
    assert_eq!(r.browser_functions, ["refund", "list"]);
    let r = slice("export async function f(a: string): Promise<string>;\nexport async function f(a: any) { return process.env.X + a; }\nexport async function g(a: string): Promise<string>;\nexport async function g(a: any) { return a; }");
    assert_eq!(r.browser_functions, ["g"]);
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
