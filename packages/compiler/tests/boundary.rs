//! What reaches the browser. Each source below is a file someone could
//! plausibly write; the assertions are about the bundle text, because that is
//! what a visitor can read.

use compiler::slicer::{SliceResult, Transformer};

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
export function Mail() { return <p>{process.env.SITE}</p>; }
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
