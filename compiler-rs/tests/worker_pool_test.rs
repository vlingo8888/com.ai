use compiler_rs::worker_pool;
use std::fs;
use std::path::PathBuf;

fn temp_project(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("nata_worker_test_{name}_{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

fn bun_available() -> bool {
    std::process::Command::new(compiler_rs::rpc::find_bun_bin()).arg("--version").output().is_ok()
}

#[tokio::test]
async fn worker_keeps_state_between_requests_and_captures_output() {
    if !bun_available() {
        return;
    }
    let root = temp_project("state");
    let script = r#"
globalThis.__count = (globalThis.__count || 0) + 1;
console.log("count", globalThis.__count);
console.error("to stderr");
"#;
    let first = worker_pool::run(&root, script).await.unwrap();
    let second = worker_pool::run(&root, script).await.unwrap();

    assert!(first.success && second.success);
    assert_eq!(first.stdout, "count 1\n");
    // Same process: module-level state survives, which is what keeps imports and the DB warm
    assert_eq!(second.stdout, "count 2\n");
    assert_eq!(second.stderr, "to stderr\n");
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn process_exit_ends_the_request_not_the_worker() {
    if !bun_available() {
        return;
    }
    let root = temp_project("exit");
    let failed = worker_pool::run(&root, "process.stdout.write('bye'); process.exit(3);").await.unwrap();
    assert!(!failed.success);
    assert_eq!(failed.stdout, "bye");

    let thrown = worker_pool::run(&root, "throw new Error('boom');").await.unwrap();
    assert!(!thrown.success);
    assert!(thrown.stderr.contains("boom"));

    let ok = worker_pool::run(&root, "console.log('still alive');").await.unwrap();
    assert!(ok.success);
    assert_eq!(ok.stdout, "still alive\n");
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn restart_drops_module_state() {
    if !bun_available() {
        return;
    }
    let root = temp_project("restart");
    let script = "globalThis.__n = (globalThis.__n || 0) + 1; console.log(globalThis.__n);";
    assert_eq!(worker_pool::run(&root, script).await.unwrap().stdout, "1\n");
    worker_pool::restart(&root).await;
    assert_eq!(worker_pool::run(&root, script).await.unwrap().stdout, "1\n");
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn concurrent_requests_run_in_parallel_with_isolated_state() {
    if !bun_available() {
        return;
    }
    let root = temp_project("concurrent");
    // Each request stores its own cookie map, waits, then reads it back
    let script = |name: &str| {
        format!(
            r#"
globalThis.__NATA_COOKIES__ = new Map([["user", "{name}"]]);
await new Promise((r) => setTimeout(r, 300));
console.log(globalThis.__NATA_COOKIES__.get("user"), typeof window);
"#
        )
    };
    // Warm up so the timing below measures requests, not process startup
    worker_pool::run(&root, "1;").await.unwrap();

    let (alice, bob) = (script("alice"), script("bob"));
    let started = std::time::Instant::now();
    let (a, b) = tokio::join!(worker_pool::run(&root, &alice), worker_pool::run(&root, &bob));
    let elapsed = started.elapsed();

    // `window` only exists while rendering (SSR), never in actions or route handlers
    assert_eq!(a.unwrap().stdout, "alice undefined\n");
    assert_eq!(b.unwrap().stdout, "bob undefined\n");
    // Two 300ms requests overlapping, not queued one after the other
    assert!(elapsed < std::time::Duration::from_millis(550), "took {elapsed:?}");
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn request_bodies_round_trip_as_raw_bytes() {
    if !bun_available() {
        return;
    }
    let root = temp_project("route");
    fs::write(
        root.join("route.ts"),
        r#"export async function POST(req: Request) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  return new Response(bytes.reverse(), { headers: { "content-type": "application/octet-stream" } });
}
"#,
    )
    .unwrap();
    let input = serde_json::json!({
        "filePath": root.join("route.ts"),
        "url": "http://localhost/api",
        "method": "POST",
        "params": {},
        "searchParams": {},
        "headers": {},
        "cookiesStr": "",
    });
    let body: Vec<u8> = vec![0, 1, 2, 255, 254];
    let reply = worker_pool::call(&root, "route", input, body).await.unwrap();
    assert_eq!(reply.output()["status"], 200);
    assert_eq!(reply.body, vec![254, 255, 2, 1, 0]);
    let _ = fs::remove_dir_all(&root);
}

fn write(root: &std::path::Path, rel: &str, contents: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}

/// Imports a server module through the worker's layer loader and prints `expr` evaluated on it
async fn eval_module(root: &std::path::Path, specifier: &str, expr: &str) -> worker_pool::ScriptOutput {
    let script = format!("const m = await import({}); console.log({expr});", serde_json::to_string(specifier).unwrap());
    worker_pool::run(root, &script).await.unwrap()
}

#[tokio::test]
async fn server_modules_load_through_the_engine_and_update_without_restart() {
    if !bun_available() {
        return;
    }
    let root = temp_project("layers_hmr");
    write(&root, "package.json", r#"{"name":"app"}"#);
    write(&root, "lib/message.ts", "export const message: string = \"one\";");
    write(&root, "app/page.ts", "import { message } from \"../lib/message\";\nexport const shout = message.toUpperCase();");
    let page = root.join("app/page.ts");
    let graph = compiler_rs::module_graph::for_root(&root);
    let spec = || graph.read().unwrap().specifier(&page, compiler_rs::resolver::Layer::Rsc);

    let first = eval_module(&root, &spec(), "m.shout").await;
    assert!(first.success, "{}", first.stderr);
    assert_eq!(first.stdout, "ONE\n");
    worker_pool::run(&root, "globalThis.__kept = 'still here';").await.unwrap();

    write(&root, "lib/message.ts", "export const message: string = \"two\";");
    graph.write().unwrap().invalidate(&root.join("lib/message.ts"));
    assert!(spec().ends_with("?v=1"), "the importer gets a new specifier: {}", spec());

    let started = std::time::Instant::now();
    let second = eval_module(&root, &spec(), "m.shout + ' ' + globalThis.__kept").await;
    let elapsed = started.elapsed();
    assert!(second.success, "{}", second.stderr);
    // New code, same process (state kept): no restart
    assert_eq!(second.stdout, "TWO still here\n");
    println!("reload after edit: {:?}", elapsed);
    assert!(elapsed < std::time::Duration::from_millis(500), "reload took {:?}", elapsed);
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn react_server_layer_resolves_commonjs_with_react_server_conditions() {
    if !bun_available() {
        return;
    }
    let root = temp_project("layers_cjs");
    write(&root, "package.json", r#"{"name":"app"}"#);
    write(&root, "node_modules/fake-react/package.json", r#"{"name":"fake-react","exports":{".":{"react-server":"./server.js","default":"./index.js"}}}"#);
    write(&root, "node_modules/fake-react/server.js", "'use strict';\nmodule.exports = require('./cjs/server.js');");
    write(&root, "node_modules/fake-react/cjs/server.js", "exports.kind = 'server'; exports.path = require('node:path').sep;");
    write(&root, "node_modules/fake-react/index.js", "exports.kind = 'client'; exports.path = '';");
    write(&root, "app/page.ts", "import { kind, path } from \"fake-react\";\nexport const where = kind + (path ? '' : '?');");
    let page = root.join("app/page.ts");

    let rsc = eval_module(&root, &format!("rsc:{}", page.display()), "m.where").await;
    assert!(rsc.success, "{}", rsc.stderr);
    assert_eq!(rsc.stdout, "server\n");
    // The SSR layer shares installed packages with Bun's own resolution (default conditions)
    let ssr = eval_module(&root, &format!("ssr:{}", page.display()), "m.where").await;
    assert!(ssr.success, "{}", ssr.stderr);
    assert_eq!(ssr.stdout, "client?\n");
    let _ = fs::remove_dir_all(&root);
}

/// A browser that goes away drops its request. While the worker is busy its stdin is full, so the
/// frame may be half written by then: the rest must still follow, or the worker reads the next
/// request as the end of this one and never answers again.
#[tokio::test]
async fn a_request_cancelled_while_it_is_sent_does_not_break_the_next_ones() {
    if !bun_available() {
        return;
    }
    let root = temp_project("cancelled");
    worker_pool::run(&root, "1;").await.unwrap();

    let busy_root = root.clone();
    let busy = tokio::spawn(async move {
        worker_pool::run(&busy_root, "const end = Date.now() + 1500; while (Date.now() < end); console.log('done');").await
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    // Much larger than a pipe buffer: the write waits for the busy worker
    let large = format!("/*{}*/ 1;", "x".repeat(8 * 1024 * 1024));
    let cancelled = tokio::time::timeout(std::time::Duration::from_millis(300), worker_pool::run(&root, &large)).await;
    assert!(cancelled.is_err(), "the request should still have been in flight");

    let next = tokio::time::timeout(std::time::Duration::from_secs(15), worker_pool::run(&root, "console.log('alive');"))
        .await
        .expect("the worker stopped answering")
        .unwrap();
    assert_eq!(next.stdout, "alive\n");
    assert_eq!(busy.await.unwrap().unwrap().stdout, "done\n");
    let _ = fs::remove_dir_all(&root);
}

/// Stand-ins for `@tailwindcss/node` and `@tailwindcss/oxide`: candidates are the words of
/// `classes.txt`, and the number of compilations is kept in `compiles.txt`
fn fake_tailwind(root: &std::path::Path) {
    write(root, "node_modules/@tailwindcss/node/package.json", r#"{"name":"@tailwindcss/node","version":"4.0.0","type":"module","main":"index.js"}"#);
    write(
        root,
        "node_modules/@tailwindcss/node/index.js",
        r#"
import { readFileSync, writeFileSync, existsSync } from "fs";
export async function compile() {
  const n = existsSync("compiles.txt") ? Number(readFileSync("compiles.txt", "utf-8")) : 0;
  await new Promise((r) => setTimeout(r, 100));
  writeFileSync("compiles.txt", String(n + 1));
  const seen = new Set();
  return { root: null, sources: [], build(candidates) { for (const c of candidates) seen.add(c); return [...seen].map((c) => `.${c}{}`).join(""); } };
}
export const optimize = (code) => ({ code });
"#,
    );
    write(root, "node_modules/@tailwindcss/oxide/package.json", r#"{"name":"@tailwindcss/oxide","version":"4.0.0","type":"module","main":"index.js"}"#);
    write(
        root,
        "node_modules/@tailwindcss/oxide/index.js",
        r#"
import { readFileSync } from "fs";
export class Scanner { scan() { return readFileSync("classes.txt", "utf-8").split(/\s+/).filter(Boolean); } }
"#,
    );
}

async fn worker_css(root: &std::path::Path) -> String {
    let input = serde_json::json!({ "entry": null, "css": "@import \"tailwindcss\";" });
    let reply = worker_pool::call(root, "css", input, Vec::new()).await.unwrap();
    assert_eq!(reply.error(), None);
    reply.output()["css"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn simultaneous_stylesheet_requests_compile_once() {
    if !bun_available() {
        return;
    }
    let root = temp_project("css_once");
    fake_tailwind(&root);
    write(&root, "classes.txt", "flex");
    let (a, b, c) = tokio::join!(worker_css(&root), worker_css(&root), worker_css(&root));
    assert_eq!((a.as_str(), b.as_str(), c.as_str()), (".flex{}", ".flex{}", ".flex{}"));
    // One compilation each would leave a busy worker compiling the same file again and again
    assert_eq!(fs::read_to_string(root.join("compiles.txt")).unwrap(), "1");
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn the_stylesheet_gets_classes_added_after_it_was_compiled() {
    if !bun_available() {
        return;
    }
    let root = temp_project("css_classes");
    fake_tailwind(&root);
    write(&root, "classes.txt", "flex");
    assert_eq!(worker_css(&root).await, ".flex{}");
    // Only a source file changes, not the CSS
    write(&root, "classes.txt", "flex grid");
    assert_eq!(worker_css(&root).await, ".flex{}.grid{}");
    assert_eq!(fs::read_to_string(root.join("compiles.txt")).unwrap(), "1");
    let _ = fs::remove_dir_all(&root);
}
