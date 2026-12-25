use std::path::{Path, PathBuf};

use super::module::{compile_module, CompiledModule, Directive, ModuleCompileOptions};
use super::server_actions::action_id;
use crate::resolver::oxc_tests::workspace;
use crate::resolver::Layer;

fn project(name: &str, extra: &[(&str, &str)]) -> PathBuf {
    let mut files: Vec<(&str, &str)> = vec![
        // Its own React 19 set (otherwise the App Router runs on the framework's React, see framework_react.rs)
        ("package.json", r#"{"name":"app","dependencies":{"react":"19.3.0","react-dom":"19.3.0","react-server-dom-webpack":"19.3.0"}}"#),
        ("node_modules/react/package.json", r#"{"name":"react","exports":{".":{"react-server":"./react.react-server.js","default":"./index.js"},"./jsx-dev-runtime":{"react-server":"./jsx-dev-runtime.react-server.js","default":"./jsx-dev-runtime.js"},"./jsx-runtime":{"react-server":"./jsx-runtime.react-server.js","default":"./jsx-runtime.js"}}}"#),
        ("node_modules/react/index.js", ""),
        ("node_modules/react/react.react-server.js", ""),
        ("node_modules/react/jsx-dev-runtime.js", ""),
        ("node_modules/react/jsx-dev-runtime.react-server.js", ""),
        ("node_modules/react/jsx-runtime.js", ""),
        ("node_modules/react/jsx-runtime.react-server.js", ""),
        ("node_modules/react-server-dom-webpack/package.json", r#"{"name":"react-server-dom-webpack","exports":{"./server.edge":"./server.edge.js","./client.edge":"./client.edge.js","./client.browser":"./client.browser.js"}}"#),
        ("node_modules/react-server-dom-webpack/server.edge.js", ""),
        ("node_modules/react-server-dom-webpack/client.edge.js", ""),
        ("node_modules/lucide-react/package.json", r#"{"name":"lucide-react","module":"./dist/esm/index.js","main":"./dist/cjs/index.js"}"#),
        ("node_modules/lucide-react/dist/esm/index.js", "export const Star = () => null;"),
        ("node_modules/lucide-react/dist/cjs/index.js", ""),
        ("lib/posts.ts", "export async function getPosts() { return []; }"),
        ("app/globals.css", "body {}"),
        ("app/button.tsx", "\"use client\";\nexport function Button() { return <button />; }"),
    ];
    files.extend_from_slice(extra);
    workspace(name, &files)
}

fn compile(root: &Path, rel: &str, layer: Layer) -> CompiledModule {
    let file = root.join(rel);
    let source = std::fs::read_to_string(&file).unwrap();
    compile_module(
        &source,
        &ModuleCompileOptions { root, file: &file, layer, development: true, refresh: false, package_specifier: None },
    )
    .unwrap_or_else(|e| panic!("{}", e))
}

const PAGE: &str = r#"import { getPosts } from "@/lib/posts";
import { Button } from "./button";
import { Star } from "lucide-react";
import Link from "next/link";
import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Home" };

export default async function Page() {
  const posts = await getPosts();
  return <main><Button /><Star /><Link href="/a">a</Link>{posts.length}</main>;
}
"#;

#[test]
fn mod_001_browser_imports_become_dev_server_urls() {
    let root = project("client_urls", &[("app/page.tsx", PAGE)]);
    let out = compile(&root, "app/page.tsx", Layer::Client);
    assert!(out.code.contains("\"/_bundle/lib/posts.ts\""), "{}", out.code);
    assert!(out.code.contains("\"/_bundle/app/button.tsx\""), "{}", out.code);
    assert!(out.code.contains("\"/_nata/deps/lucide-react\""), "{}", out.code);
    assert!(out.code.contains("\"/_nata/shims/next/link\""), "{}", out.code);
    assert!(out.code.contains("\"/_nata/css/app/globals.css\""), "{}", out.code);
    assert!(out.code.contains("\"/_nata/deps/react/jsx-dev-runtime\""), "automatic JSX runtime: {}", out.code);
    assert!(!out.code.contains("Metadata"), "type-only import is dropped: {}", out.code);
    assert_eq!(out.directive, None);
    assert_eq!(out.exports, vec!["metadata".to_string(), "default".to_string()]);
    assert!(out.imports.contains(&root.join("lib/posts.ts")));
}

#[test]
fn mod_002_react_server_layer_loads_through_the_rsc_namespace() {
    let root = project("rsc_urls", &[("app/page.tsx", PAGE)]);
    let out = compile(&root, "app/page.tsx", Layer::Rsc);
    let ns = |rel: &str| format!("\"rsc:{}\"", root.join(rel).to_string_lossy());
    assert!(out.code.contains(&ns("lib/posts.ts")), "{}", out.code);
    assert!(out.code.contains(&ns("app/button.tsx")), "{}", out.code);
    assert!(out.code.contains(&ns("node_modules/lucide-react/dist/esm/index.js")), "{}", out.code);
    assert!(out.code.contains(&ns("node_modules/react/jsx-dev-runtime.react-server.js")), "{}", out.code);
    assert!(out.code.contains("\"rsc:/__nata_client_shim/next/link\""), "{}", out.code);
    // CSS is handled natively, identical in both layers
    assert!(out.code.contains(&format!("\"{}\"", root.join("app/globals.css").to_string_lossy())), "{}", out.code);
    assert!(out.package_imports.iter().any(|(spec, _)| spec == "lucide-react"));
}

#[test]
fn mod_003_ssr_layer_shares_installed_packages() {
    let root = project("ssr_urls", &[("app/page.tsx", PAGE)]);
    let out = compile(&root, "app/page.tsx", Layer::Ssr);
    assert!(out.code.contains("from \"lucide-react\""), "{}", out.code);
    assert!(out.code.contains("\"react/jsx-dev-runtime\""), "{}", out.code);
    assert!(out.code.contains(&format!("\"ssr:{}\"", root.join("lib/posts.ts").to_string_lossy())), "{}", out.code);
    assert!(out.code.contains("from \"next/link\""), "{}", out.code);
}

#[test]
fn mod_004_use_client_is_a_client_reference_on_the_server() {
    let root = project("client_ref", &[]);
    let out = compile(&root, "app/button.tsx", Layer::Rsc);
    assert_eq!(out.directive, Some(Directive::UseClient));
    assert!(out.is_reference_stub);
    assert!(out.code.contains("registerClientReference"), "{}", out.code);
    assert!(out.code.contains("\"/_bundle/app/button.tsx\", \"Button\""), "{}", out.code);
    assert!(!out.code.contains("<button"), "{}", out.code);
    // The browser and SSR still get the component itself
    let client = compile(&root, "app/button.tsx", Layer::Client);
    assert!(!client.is_reference_stub);
    assert!(client.code.contains("\"button\""), "{}", client.code);
}

const ACTIONS: &str = r#""use server";
import { getPosts } from "@/lib/posts";

let todos: string[] = [];

export async function addTodo(prev: unknown, formData: FormData) {
  todos.push(String(formData.get("title")));
  return { todos, where: typeof window === "undefined" ? "server" : "browser" };
}

export const greet = async (name: string) => `Hello, ${name}`;

export default async function reset() { todos = []; await getPosts(); }
"#;

#[test]
fn mod_005_use_server_module_registers_actions_on_the_server() {
    let root = project("actions_rsc", &[("app/actions.ts", ACTIONS)]);
    let out = compile(&root, "app/actions.ts", Layer::Rsc);
    assert_eq!(out.directive, Some(Directive::UseServer));
    let names: Vec<&str> = out.actions.iter().map(|(_, n)| n.as_str()).collect();
    assert_eq!(names, vec!["addTodo", "greet", "default"]);
    assert_eq!(out.actions[0].0, action_id("app/actions.ts", "addTodo"));
    assert!(out.code.contains(&format!("__nata_action(addTodo, \"{}\")", action_id("app/actions.ts", "addTodo"))), "{}", out.code);
    assert!(out.code.contains("todos.push"), "action body stays on the server: {}", out.code);
    assert!(out.code.contains(&format!("rsc:{}", root.join("node_modules/react-server-dom-webpack/server.edge.js").to_string_lossy())), "{}", out.code);
}

#[test]
fn mod_006_use_server_module_is_only_references_in_the_browser() {
    let root = project("actions_client", &[("app/actions.ts", ACTIONS)]);
    for layer in [Layer::Client, Layer::Ssr] {
        let out = compile(&root, "app/actions.ts", layer);
        assert!(out.is_reference_stub);
        assert!(!out.code.contains("todos"), "server code leaked into {:?}: {}", layer, out.code);
        assert!(!out.code.contains("getPosts"), "{}", out.code);
        assert!(out.code.contains(&format!("export const addTodo = __nata_server_ref(\"{}\"", action_id("app/actions.ts", "addTodo"))), "{}", out.code);
        assert!(out.code.contains("export default __nata_server_ref("), "{}", out.code);
        assert_eq!(out.actions.len(), 3);
    }
    let browser = compile(&root, "app/actions.ts", Layer::Client);
    assert!(browser.code.contains("/_nata/deps/react-server-dom-webpack/client.browser"), "{}", browser.code);
    // The project's own React: loaded natively, one instance with react-dom/server
    let ssr = compile(&root, "app/actions.ts", Layer::Ssr);
    assert!(ssr.code.contains("from \"react-server-dom-webpack/client.edge\""), "{}", ssr.code);
}

#[test]
fn mod_007_inline_server_actions_are_hoisted_with_their_closure() {
    let page = r#"import { db } from "core";
export default async function Page({ id }: { id: string }) {
  const prefix = "item-";
  async function save(formData: FormData) {
    "use server";
    await db.insertInto("items").values({ id: prefix + id, title: formData.get("title") }).execute();
  }
  const remove = async () => { "use server"; console.log("remove"); };
  return <form action={save}><button formAction={remove}>x</button></form>;
}
"#;
    let root = project("inline_actions", &[("app/page.tsx", page)]);
    let out = compile(&root, "app/page.tsx", Layer::Rsc);
    assert_eq!(out.actions.len(), 2, "{}", out.code);
    assert_eq!(out.actions[0].1, "$$ACTION_0");
    let id0 = action_id("app/page.tsx", "$$ACTION_0");
    // Captured variables are sealed into one bound argument and opened by the action
    assert!(out.code.contains(&format!("const save = $$ACTION_0.bind(null, __nata_seal(\"{id0}\", [\n        prefix,\n        id\n    ]))")), "{}", out.code);
    assert!(out.code.contains("const remove = $$ACTION_1;"), "{}", out.code);
    assert!(out.code.contains("export async function $$ACTION_0($$ACTION_CLOSURE_BOUND, formData)"), "{}", out.code);
    assert!(out.code.contains(&format!("const [prefix, id] = __nata_open(\"{id0}\", $$ACTION_CLOSURE_BOUND);")), "{}", out.code);
    assert!(out.code.contains("function __nata_seal(id, values)"), "{}", out.code);
    assert!(out.code.contains("from \"core\""), "core stays shared: {}", out.code);
    assert!(out.code.contains(&format!("__nata_action($$ACTION_0, \"{}\")", action_id("app/page.tsx", "$$ACTION_0"))), "{}", out.code);
}

#[test]
fn mod_008_type_exports_are_not_exports() {
    let src = "\"use client\";\nexport type Props = { a: string };\nexport interface X {}\nexport enum Color { Red }\nexport { a as b, type Props as P };\nconst a = 1;\n";
    let root = project("type_exports", &[("app/x.tsx", src)]);
    let out = compile(&root, "app/x.tsx", Layer::Client);
    assert_eq!(out.exports, vec!["Color".to_string(), "b".to_string()]);
}


#[test]
fn mod_009_use_cache_functions_run_through_the_data_cache() {
    let src = r#"import { cacheLife } from "next/cache";
export async function getPosts(limit: number) {
  "use cache";
  cacheLife("hours");
  return [limit];
}
export const getUser = async (id: string) => {
  "use cache";
  return { id };
};
export default async function Page({ tenant }: { tenant: string }) {
  async function load(n: number) {
    "use cache";
    return tenant + n;
  }
  return await load(1);
}
export async function notCached() { return 1; }
"#;
    let root = project("use_cache", &[("app/page.tsx", src), (".nata/next/cache-runtime.ts", "export function cacheCall() {}")]);
    let out = compile(&root, "app/page.tsx", Layer::Rsc);
    let code = &out.code;
    assert!(code.contains("import { cacheCall as __nata_cache_call } from \"rsc:"), "{code}");
    assert!(code.contains("__nata_cache_call(\"app/page.tsx#getPosts\", [\n"), "{code}");
    assert!(code.contains("export async function getPosts(...$$nata_args)"), "keeps the name and hoisting: {code}");
    assert!(code.contains("\"app/page.tsx#getUser\""), "{code}");
    // Closed-over variables are part of the key
    assert!(code.contains("\"app/page.tsx#load\""), "{code}");
    assert!(code.contains("tenant\n"), "captured tenant: {code}");
    assert!(!code.contains("\"use cache\""), "{code}");
    assert!(code.contains("export async function notCached() {\n    return 1;"), "{code}");
    // Browser code is never wrapped
    let client = compile(&root, "app/page.tsx", Layer::Client);
    assert!(!client.code.contains("__nata_cache_call"));
}

#[test]
fn mod_010_file_level_use_cache_wraps_every_async_export() {
    let src = "\"use cache\";\nexport async function a() { return 1; }\nexport async function b(x: number) { return x; }\nexport function sync() { return 2; }\n";
    let root = project("use_cache_file", &[("lib/data.ts", src)]);
    let out = compile(&root, "lib/data.ts", Layer::Rsc);
    assert!(out.code.contains("\"lib/data.ts#a\""), "{}", out.code);
    assert!(out.code.contains("\"lib/data.ts#b\""), "{}", out.code);
    assert!(out.code.contains("export function sync() {\n    return 2;"), "{}", out.code);
}

#[test]
fn mod_011_public_env_is_inlined_in_the_browser_only() {
    let src = "export const a = process.env.NEXT_PUBLIC_API;\nexport const b = process.env.SECRET_KEY;\nexport const c = process.env.NODE_ENV;\nexport const d = process.env[\"NEXT_PUBLIC_API\"];\n";
    let root = project("env_inline", &[("app/config.ts", src), (".env", "NEXT_PUBLIC_API=https://api.example.com\nSECRET_KEY=s3cret\n")]);
    let client = compile(&root, "app/config.ts", Layer::Client);
    assert!(client.code.contains("export const a = \"https://api.example.com\""), "{}", client.code);
    assert!(client.code.contains("export const b = undefined"), "{}", client.code);
    assert!(client.code.contains("export const c = \"development\""), "{}", client.code);
    assert!(client.code.contains("export const d = \"https://api.example.com\""), "{}", client.code);
    assert!(!client.code.contains("s3cret"));
    // The server reads its environment at runtime
    let server = compile(&root, "app/config.ts", Layer::Rsc);
    assert!(server.code.contains("process.env.SECRET_KEY"), "{}", server.code);
}

#[test]
fn mod_client_only_react_import_in_server_component_is_a_compile_error() {
    let root = project(
        "server_react_imports",
        &[
            // Server-only: a route segment export, an async component, a server-only import
            ("app/page.tsx", "import { useMemo, useState } from \"react\";\nexport const metadata = { title: \"x\" };\nexport default function Page() { const [n] = useState(0); return <b>{n}</b>; }\n"),
            ("components/async.tsx", "import { useState } from \"react\";\nexport default async function A() { return null; }\n"),
            ("components/db.tsx", "import { useState } from \"react\";\nimport { db } from \"core\";\nexport function D() { useState(0); return null; }\n"),
            ("components/client.tsx", "\"use client\";\nimport { useState } from \"react\";\nexport function C() { useState(0); return null; }\n"),
            ("components/types.tsx", "import type { Dispatch } from \"react\";\nimport { type SetStateAction, useMemo, cache } from \"react\";\nexport const f = cache(() => 1);\n"),
            ("node_modules/lib/index.js", "import { useState } from \"react\";\nexport const x = 1;\n"),
        ],
    );
    let compile_err = |rel: &str, layer: Layer| {
        let file = root.join(rel);
        let source = std::fs::read_to_string(&file).unwrap();
        compile_module(&source, &ModuleCompileOptions { root: &root, file: &file, layer, development: true, refresh: false, package_specifier: None }).err()
    };

    let err = compile_err("app/page.tsx", Layer::Rsc).expect("useState in a module that must be a Server Component is rejected");
    assert!(err.message.starts_with("You're importing a component that needs `useState`. This React Hook only works in a Client Component."), "{}", err.message);
    assert!(err.message.contains("https://nextjs.org/docs/app/api-reference/directives/use-client"), "{}", err.message);
    assert_eq!((err.file.as_str(), err.line, err.column), ("app/page.tsx", Some(1), Some(19)));
    assert!(err.frame.contains("import { useMemo, useState }"), "{}", err.frame);
    assert!(compile_err("components/async.tsx", Layer::Rsc).is_some());
    assert!(compile_err("components/db.tsx", Layer::Rsc).is_some());

    // The same file is fine where React has every API, and so are client modules, type imports,
    // server-safe APIs and packages
    assert!(compile_err("app/page.tsx", Layer::Ssr).is_none());
    assert!(compile_err("components/client.tsx", Layer::Rsc).is_none());
    assert!(compile_err("components/types.tsx", Layer::Rsc).is_none());
    assert!(compile_err("node_modules/lib/index.js", Layer::Rsc).is_none());
}

#[test]
fn mod_app_module_that_needs_the_browser_runs_as_a_client_component() {
    let root = project(
        "inferred_client",
        &[
            ("node_modules/react-server-dom-webpack/package.json", "{\"name\":\"react-server-dom-webpack\",\"exports\":{\"./server.edge\":\"./server.edge.js\"}}"),
            ("node_modules/react-server-dom-webpack/server.edge.js", "export function registerClientReference() {}\n"),
            ("components/counter.tsx", "import { useState } from \"react\";\nexport function Counter() { const [n] = useState(0); return <b>{n}</b>; }\n"),
            ("components/theme.tsx", "import * as React from \"react\";\nconst Ctx = React.createContext(null);\nexport function Theme({ children }: any) { return <Ctx.Provider value={null}>{children}</Ctx.Provider>; }\n"),
            ("components/button.tsx", "export default function Buy() { return <button onClick={() => alert(1)}>Buy</button>; }\n"),
            ("hooks/use-mobile.ts", "export function useIsMobile() { return false; }\n"),
            ("components/nav.tsx", "import { useIsMobile } from \"@/hooks/use-mobile\";\nexport function Nav() { return useIsMobile() ? null : <nav />; }\n"),
            ("components/static.tsx", "import { useMemo } from \"react\";\nexport function S() { return <a href=\"/\" className=\"x\">home</a>; }\n"),
            ("tsconfig.json", "{\"compilerOptions\":{\"paths\":{\"@/*\":[\"./*\"]}}}"),
        ],
    );
    for rel in ["components/counter.tsx", "components/theme.tsx", "components/button.tsx", "components/nav.tsx"] {
        let out = compile(&root, rel, Layer::Rsc);
        assert_eq!(out.directive, Some(Directive::UseClient), "{rel}");
        assert!(out.is_reference_stub, "{rel}: {}", out.code);
        // The other layers see the same directive (client entries of `com build`, Fast Refresh)
        assert_eq!(compile(&root, rel, Layer::Client).directive, Some(Directive::UseClient), "{rel}");
    }
    let out = compile(&root, "components/static.tsx", Layer::Rsc);
    assert_eq!(out.directive, None);
    assert!(!out.is_reference_stub);
}

#[test]
fn mod_012_browser_require_becomes_a_hoisted_import() {
    let src = "\"use client\";\nlet nav: any[] = [];\ntry {\n  const m = require(\"@/lib/posts\");\n  nav = m.getPosts;\n} catch (_) {}\nlet auth: any;\ntry {\n  auth = require(\"@/features/missing\");\n} catch (_) {}\nexport function Nav() { return nav; }\n";
    let root = project("client_require", &[("app/nav.tsx", src)]);
    let out = compile(&root, "app/nav.tsx", Layer::Client);
    assert!(out.code.contains("import * as __nata_req_0 from \"/_bundle/lib/posts.ts\""), "{}", out.code);
    assert!(out.code.contains("const m = __nata_req_0"), "{}", out.code);
    assert!(out.code.contains("Cannot find module '@/features/missing'"), "missing module throws where required: {}", out.code);
    assert!(!out.code.contains("require("), "{}", out.code);
    // The server layers keep CommonJS `require`
    let server = compile(&root, "app/nav.tsx", Layer::Ssr);
    assert!(server.code.contains("require("), "{}", server.code);
}

#[test]
fn mod_013_ts_files_parse_generic_arrows_without_jsx() {
    // A `.ts` file is not TSX: `<T>(x) => x` is a generic arrow, even when a string holds "</"
    let src = "type Spec<T> = { kind: string; label?: string };\nexport const tag = \"</b>\";\nexport const part = {\n  frame: <T>(label?: string, o: { accordion?: boolean } = {}): Spec<T> => ({ kind: \"frame\", label, ...o }),\n};\n";
    let root = project("ts_generic_arrow", &[("lib/spec.ts", src)]);
    let out = compile(&root, "lib/spec.ts", Layer::Ssr);
    assert!(out.code.contains("frame: (label"), "{}", out.code);
}

#[test]
fn mod_014_browser_imports_plain_values_of_a_modules_barrel() {
    // `modules/<domain>/index.ts` re-exports both domain data and server actions: only the actions are RPC
    let dialog = "\"use client\";\nimport { PAGE_TEMPLATES, SUBPAGE_TEMPLATES as SUB, slugify, createPage, listPages } from \"@/modules/site\";\nexport const choices = [...SUB, ...PAGE_TEMPLATES.map((p) => p.id), slugify(\"A\")];\nexport const go = () => [createPage(), listPages()];\n";
    let root = project(
        "legacy_rpc_barrel",
        &[
            ("modules/site/index.ts", "export * from \"./domain/templates\";\nexport { slugify } from \"./domain/slug\";\nexport * from \"./presentation\";\n"),
            ("modules/site/domain/templates.ts", "export const PAGE_TEMPLATES = [{ id: \"home\" }];\nexport const SUBPAGE_TEMPLATES = [\"blank\"] as const;\n"),
            ("modules/site/domain/slug.ts", "export function slugify(s: string) { return s.toLowerCase(); }\n"),
            ("modules/site/presentation/index.ts", "export * from \"./site.actions\";\nexport * from \"./legacy\";\n"),
            ("modules/site/presentation/site.actions.ts", "\"use server\";\nexport async function createPage() { return 1; }\n"),
            ("modules/site/presentation/legacy.ts", "export async function listPages() { return []; }\n"),
            ("features/site/dialog.tsx", dialog),
        ],
    );
    let out = compile(&root, "features/site/dialog.tsx", Layer::Client);
    assert!(out.code.contains("import { PAGE_TEMPLATES } from \"/_bundle/modules/site/domain/templates.ts\""), "{}", out.code);
    assert!(out.code.contains("import { SUBPAGE_TEMPLATES as SUB } from \"/_bundle/modules/site/domain/templates.ts\""), "{}", out.code);
    assert!(out.code.contains("import { slugify } from \"/_bundle/modules/site/domain/slug.ts\""), "{}", out.code);
    // "use server" actions and legacy actions of `presentation/` stay calls to /_nata/rpc
    assert!(out.code.contains("const createPage = new Proxy"), "{}", out.code);
    assert!(out.code.contains("const listPages = new Proxy"), "{}", out.code);
    assert!(!out.code.contains("const SUB = new Proxy"), "{}", out.code);
}

#[test]
fn mod_015_server_imports_of_packages_that_are_not_installed_are_listed() {
    let action = "\"use server\";\nimport { nanoid } from \"nanoid\";\nimport { z } from \"zod/v4\";\nimport { Star } from \"lucide-react\";\nimport { a } from \"@/lib/missing\";\nimport fs from \"node:fs\";\nexport async function create() { return [nanoid(), z, Star, a, fs]; }\n";
    let root = project(
        "missing_packages",
        &[
            ("modules/posts/actions.ts", action),
            ("node_modules/lib-with-optional/package.json", r#"{"name":"lib-with-optional","module":"./index.js"}"#),
            ("node_modules/lib-with-optional/index.js", "import \"optional-peer\";\nexport const x = 1;\n"),
        ],
    );
    let out = compile(&root, "modules/posts/actions.ts", Layer::Rsc);
    // One entry per package (`zod/v4` is `zod`); installed packages, aliases and builtins are not listed
    assert_eq!(out.missing_packages, vec!["nanoid".to_string(), "zod".to_string()]);
    // A package's own imports are its business (optional peers)
    let dep = compile(&root, "node_modules/lib-with-optional/index.js", Layer::Rsc);
    assert!(dep.missing_packages.is_empty(), "{:?}", dep.missing_packages);
}

/// lucide-react 1.x: `node` (CommonJS, whole package) stands before `import` in its `exports`
#[test]
fn mod_016b_server_components_skip_the_commonjs_node_entry_of_a_barrel() {
    let root = project(
        "barrel_node_entry",
        &[
            ("app/page.tsx", "import { Star } from \"icons\";\nexport default function Page() { return <Star />; }\n"),
            (
                "node_modules/icons/package.json",
                r#"{"name":"icons","sideEffects":false,"exports":{".":{"node":"./index.cjs","import":"./index.mjs","default":"./index.cjs"}}}"#,
            ),
            ("node_modules/icons/index.cjs", "const react = require('react');\nexports.Context = react.createContext({});\nexports.Star = () => null;\n"),
            ("node_modules/icons/index.mjs", "export { default as Star } from './star.mjs';\n"),
            ("node_modules/icons/star.mjs", "export default function Star() { return null; }\n"),
        ],
    );
    let rsc = compile(&root, "app/page.tsx", Layer::Rsc).code;
    assert!(rsc.contains("node_modules/icons/star.mjs") && !rsc.contains("index.cjs"), "{rsc}");
}

#[test]
fn mod_016_server_layers_import_package_barrels_module_by_module() {
    let page = "import { Star as S, Moon, helper, icons } from \"icons\";\nimport { Plain } from \"plain\";\nimport { Boundary } from \"client-kit\";\nimport { Impure } from \"impure\";\nimport { Sealed } from \"sealed\";\nexport default function Page() { return [S, Moon, helper, icons, Plain, Boundary, Impure, Sealed]; }\n";
    let root = project(
        "barrels",
        &[
            ("app/page.tsx", page),
            ("node_modules/icons/package.json", r#"{"name":"icons","module":"./index.mjs","sideEffects":false}"#),
            (
                "node_modules/icons/index.mjs",
                "\"use strict\";\nimport * as all from './icons/index.mjs';\nexport { all as icons };\nexport { default as Star, default as StarIcon } from './icons/star.mjs';\nexport { default as Moon } from './icons/moon.mjs';\nexport * from './extra.mjs';\n",
            ),
            ("node_modules/icons/icons/index.mjs", "export { default as Star } from './star.mjs';\n"),
            ("node_modules/icons/icons/star.mjs", "export default function Star() { return null; }\n"),
            ("node_modules/icons/icons/moon.mjs", "export default function Moon() { return null; }\n"),
            ("node_modules/icons/extra.mjs", "export const helper = 1;\n"),
            // Without "sideEffects": false the entry may do more than re-export
            ("node_modules/plain/package.json", r#"{"name":"plain","module":"./index.mjs"}"#),
            ("node_modules/plain/index.mjs", "export { Plain } from './plain.mjs';\n"),
            ("node_modules/plain/plain.mjs", "export const Plain = 1;\n"),
            // A client boundary must stay one
            ("node_modules/client-kit/package.json", r#"{"name":"client-kit","module":"./index.mjs","sideEffects":false}"#),
            ("node_modules/client-kit/index.mjs", "\"use client\";\nexport { Boundary } from './boundary.mjs';\n"),
            ("node_modules/client-kit/boundary.mjs", "export const Boundary = 1;\n"),
            // Code besides re-exports: not a barrel
            ("node_modules/impure/package.json", r#"{"name":"impure","module":"./index.mjs","sideEffects":false}"#),
            ("node_modules/impure/index.mjs", "export { Impure } from './impure.mjs';\nexport const version = 1;\n"),
            ("node_modules/impure/impure.mjs", "export const Impure = 1;\n"),
            // An `exports` map hides the files from the browser's package subpaths
            ("node_modules/sealed/package.json", r#"{"name":"sealed","sideEffects":false,"exports":{".":"./index.mjs"}}"#),
            ("node_modules/sealed/index.mjs", "export { Sealed } from './sealed.mjs';\n"),
            ("node_modules/sealed/sealed.mjs", "export const Sealed = 1;\n"),
        ],
    );
    let pkg = |rel: &str| root.join("node_modules").join(rel).to_string_lossy().replace('\\', "/");
    let rsc = compile(&root, "app/page.tsx", Layer::Rsc).code;
    for (file, binding) in [("icons/icons/star.mjs", "import S from"), ("icons/icons/moon.mjs", "import Moon from"), ("icons/extra.mjs", "import { helper } from")] {
        assert!(rsc.contains(&format!("{binding} \"rsc:{}\"", pkg(file))), "{file}: {rsc}");
    }
    // A namespace stays with the entry, and so do the other packages
    for file in ["icons/index.mjs", "plain/index.mjs", "impure/index.mjs"] {
        assert!(rsc.contains(&format!("\"rsc:{}\"", pkg(file))), "{file}: {rsc}");
    }
    assert!(!rsc.contains(&pkg("plain/plain.mjs")) && !rsc.contains(&pkg("impure/impure.mjs")) && !rsc.contains(&pkg("client-kit/boundary.mjs")), "{rsc}");
    // SSR (the project's own React: packages load natively, by path)
    let ssr = compile(&root, "app/page.tsx", Layer::Ssr).code;
    assert!(ssr.contains(&format!("import S from \"{}\"", pkg("icons/icons/star.mjs"))), "{ssr}");
    assert!(rsc.contains(&format!("\"rsc:{}\"", pkg("sealed/sealed.mjs"))), "{rsc}");
    // The browser imports the files by package subpath, unless `exports` hides them
    let client = compile(&root, "app/page.tsx", Layer::Client).code;
    assert!(client.contains("import S from \"/_nata/deps/icons/icons/star.mjs\""), "{client}");
    assert!(client.contains("import { helper } from \"/_nata/deps/icons/extra.mjs\""), "{client}");
    assert!(client.contains("from \"/_nata/deps/icons\"") && client.contains("from \"/_nata/deps/sealed\""), "{client}");
}

/// lucide-react 1.x dropped its brand icons: one of them must not stop a server page
#[test]
fn mod_017_server_layers_render_nothing_for_a_component_a_package_no_longer_exports() {
    let barrel = "export { default as House } from \"./house.js\";\nexport * from \"./more.js\";\n";
    let page = "import { House, Facebook, IconType, format } from \"icons\";\nconst I: IconType = House;\nexport default function Page() { return <><I /><Facebook />{format}</>; }\n";
    let files = [
        ("app/page.tsx", page),
        ("node_modules/icons/package.json", r#"{"name":"icons","sideEffects":false,"module":"./index.js"}"#),
        ("node_modules/icons/index.js", barrel),
        ("node_modules/icons/house.js", "export default () => null;"),
        ("node_modules/icons/more.js", "export const Star = () => null;"),
    ];
    let root = project("barrel_missing_name", &files);
    for layer in [Layer::Rsc, Layer::Ssr] {
        let out = compile(&root, "app/page.tsx", layer);
        assert!(out.code.contains("const Facebook = (console.warn("), "{}", out.code);
        assert!(out.code.contains(r#"\"Facebook\" is not exported by icons"#), "{}", out.code);
        // A type is no export either, and a missing function still says so
        assert!(!out.code.contains("IconType"), "{}", out.code);
        assert!(out.code.contains("import { format }"), "{}", out.code);
        assert!(!out.code.contains("nata-missing"), "{}", out.code);
    }
    // The export list is not known when a part of the package is CommonJS: the import stays as written
    let mut unknown = files;
    unknown[4].1 = "module.exports = { Facebook: () => null };";
    let out = compile(&project("barrel_unknown_names", &unknown), "app/page.tsx", Layer::Rsc);
    assert!(!out.code.contains("const Facebook"), "{}", out.code);
}

/// `swiper/css` has no .css in its name: only the file it resolves to says what it is
#[test]
fn mod_018_a_package_export_that_is_a_stylesheet_is_loaded_as_one() {
    let root = project(
        "css_by_exports",
        &[
            ("app/slider.tsx", "\"use client\";\nimport \"slider/css\";\nimport { Slider } from \"slider\";\nexport default Slider;\n"),
            ("app/page.tsx", "import \"slider/css\";\nexport default function Page() { return null; }\n"),
            ("node_modules/slider/package.json", r#"{"name":"slider","exports":{".":"./index.js","./css":"./slider.css"}}"#),
            ("node_modules/slider/index.js", "export const Slider = () => null;"),
            ("node_modules/slider/slider.css", ".slider { overflow: hidden }"),
        ],
    );
    let out = compile(&root, "app/slider.tsx", Layer::Client);
    assert!(out.code.contains("import \"/_nata/css/node_modules/slider/css\""), "{}", out.code);
    let out = compile(&root, "app/page.tsx", Layer::Rsc);
    assert!(out.code.contains("node_modules/slider/slider.css\"") && !out.code.contains("rsc:/slider.css"), "{}", out.code);
    assert!(!out.imports.iter().any(|f| f.ends_with("slider.css")), "{:?}", out.imports);
    let js = crate::css_compiler::stylesheet::css_module_js(&root, "node_modules/slider/css").unwrap();
    assert!(js.contains(".slider{overflow:hidden}"), "{js}");
}

#[test]
fn mod_019_a_browser_file_that_reads_a_server_key_says_so() {
    let root = project(
        "secret_in_browser",
        &[
            ("modules/ai/service.ts", "const key = process.env.OPENAI_KEY;\nexport const ask = () => key;\n"),
            ("app/form.tsx", "\"use client\";\nexport default function Form() { return <p>{process.env.STRIPE_KEY}{process.env.NODE_ENV}</p>; }\n"),
            ("app/plain.tsx", "\"use client\";\nexport default function Plain() { return <p>{process.env.NODE_ENV}{process.env.NEXT_PUBLIC_NAME}</p>; }\n"),
        ],
    );
    let out = compile(&root, "modules/ai/service.ts", Layer::Client);
    assert!(out.code.contains("modules/ai/service.ts") && out.code.contains("OPENAI_KEY") && out.code.contains("__NATA_REPORT_ISSUE__"), "{}", out.code);
    // Not on the Issues badge: a client component may handle the missing value
    let out = compile(&root, "app/form.tsx", Layer::Client);
    assert!(out.code.contains("console.warn(") && out.code.contains("STRIPE_KEY") && !out.code.contains("__NATA_REPORT_ISSUE__"), "{}", out.code);
    assert!(!compile(&root, "app/plain.tsx", Layer::Client).code.contains("console.warn("));
    assert!(!compile(&root, "modules/ai/service.ts", Layer::Ssr).code.contains("console.warn("));
}

#[test]
fn mod_020_server_components_name_the_stylesheets_the_page_carries() {
    let root = project(
        "server_stylesheets",
        &[
            ("node_modules/slider/package.json", r#"{"name":"slider","exports":{"./css":"./slider.css"}}"#),
            ("node_modules/slider/slider.css", ".slider { overflow: hidden; }"),
            ("app/card.module.css", ".title { color: red; }"),
            ("app/extra.css", ".extra { color: blue; }"),
            ("app/layout.tsx", "import \"slider/css\";\nimport \"./globals.css\";\nimport \"./extra.css\";\nimport s from \"./card.module.css\";\nexport default function Layout({ children }) { return <main className={s.title}>{children}</main>; }"),
        ],
    );
    let out = compile(&root, "app/layout.tsx", Layer::Rsc);
    assert_eq!(out.stylesheets, ["node_modules/slider/css", "app/globals.css", "app/extra.css", "app/card.module.css"]);
    // Client components load theirs in the browser
    assert!(compile(&root, "app/layout.tsx", Layer::Ssr).stylesheets.is_empty());
    assert!(compile(&root, "app/layout.tsx", Layer::Client).stylesheets.is_empty());
    let css = |name: &str| crate::css_compiler::stylesheet::component_css(&root, name).unwrap().map(|(css, _)| css);
    assert_eq!(css("node_modules/slider/css").as_deref(), Some(".slider{overflow:hidden}"));
    assert_eq!(css("app/globals.css"), None, "already in the page");
    let mut graph = crate::module_graph::ModuleGraph::default();
    graph.upsert(&root.join("app/layout.tsx"), Layer::Rsc, [0; 32], &out);
    assert_eq!(graph.stylesheets(), ["node_modules/slider/css", "app/card.module.css", "app/extra.css", "app/globals.css"]);
}
