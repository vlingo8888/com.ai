//! Which functions `POST /_nata/rpc` may run. The request names a module and an export, so anything it
//! can reach is public: only Server Actions are. An export is one when the module that declares it starts
//! with `"use server"` (however many barrels re-export it), or the function itself does.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use swc_core::common::{sync::Lrc, SourceMap};
use swc_core::ecma::ast::*;

use super::module::{export_name, module_directive, module_exports, parse, Directive};
use crate::resolver::oxc::{self, LayerResolvers};
use crate::resolver::Layer;

/// How the runtime reaches an allowed action
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionTarget {
    /// The export called `action`
    Export,
    /// The method `action` of the default export: an object declared in a `"use server"` module
    DefaultMethod,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Found {
    Action,
    /// Exported, but internal
    Internal,
    Missing,
}

/// Whether a module may be named by a request at all: a source file of the project, outside hidden
/// folders (`.nata`) and packages. `file` and `root` must exist.
pub fn is_project_module(root: &Path, file: &Path) -> bool {
    let (Ok(root), Ok(file)) = (crate::rpc::canonicalize(root), crate::rpc::canonicalize(file)) else { return false };
    let Ok(rel) = file.strip_prefix(&root) else { return false };
    let script = file.extension().and_then(|e| e.to_str()).is_some_and(|e| matches!(e, "ts" | "tsx" | "js" | "jsx" | "mjs"));
    script
        && rel.components().all(|c| {
            let name = c.as_os_str().to_string_lossy();
            !name.starts_with('.') && name != "node_modules"
        })
}

/// The Server Action `action` of `file`, `None` when there is none by that name
pub fn find_action(root: &Path, file: &Path, action: &str) -> Option<ActionTarget> {
    if !is_project_module(root, file) {
        return None;
    }
    let resolvers = oxc::resolvers(root);
    match find(&resolvers, file, action, &mut HashSet::new()) {
        Found::Action => Some(ActionTarget::Export),
        Found::Internal => None,
        Found::Missing if action == "default" => None,
        Found::Missing => {
            (find(&resolvers, file, "default", &mut HashSet::new()) == Found::Action).then_some(ActionTarget::DefaultMethod)
        }
    }
}

fn find(resolvers: &LayerResolvers, file: &Path, name: &str, seen: &mut HashSet<(PathBuf, String)>) -> Found {
    if seen.len() > 256 || !seen.insert((file.to_path_buf(), name.to_string())) {
        return Found::Missing;
    }
    let Ok(source) = std::fs::read_to_string(file) else { return Found::Missing };
    let cm: Lrc<SourceMap> = Default::default();
    let Ok(program) = parse(&cm, &source, &file.to_string_lossy()) else { return Found::Missing };
    let Program::Module(module) = &program else { return Found::Missing };
    let use_server = module_directive(&program) == Some(Directive::UseServer);

    if module_exports(&program).0.iter().any(|e| e == name) {
        return if use_server { Found::Action } else { declared(resolvers, file, module, name, seen) };
    }
    if name == "default" {
        return Found::Missing;
    }
    // `export *`: one internal match is enough to refuse, whichever of them the runtime would pick
    let mut found = Found::Missing;
    for item in &module.body {
        let ModuleItem::ModuleDecl(ModuleDecl::ExportAll(all)) = item else { continue };
        if all.type_only {
            continue;
        }
        match follow(resolvers, file, &all.src, name, seen) {
            Found::Internal => return Found::Internal,
            Found::Action => found = Found::Action,
            Found::Missing => {}
        }
    }
    found
}

/// The module an `import` / `export … from` points at. Packages are never searched.
fn follow(resolvers: &LayerResolvers, file: &Path, src: &Str, name: &str, seen: &mut HashSet<(PathBuf, String)>) -> Found {
    match resolvers.resolve(Layer::Rsc, file, &src.value.to_string_lossy()) {
        Some(target) if !target.in_node_modules => find(resolvers, &target.path, name, seen),
        _ => Found::Missing,
    }
}

/// `name`, exported by a module without `"use server"`
fn declared(
    resolvers: &LayerResolvers,
    file: &Path,
    module: &Module,
    name: &str,
    seen: &mut HashSet<(PathBuf, String)>,
) -> Found {
    // Exported, so never "missing": that would let a method of the default export answer instead
    let exported = |found: Found| if found == Found::Missing { Found::Internal } else { found };
    for item in &module.body {
        let ModuleItem::ModuleDecl(decl) = item else { continue };
        match decl {
            ModuleDecl::ExportNamed(n) if !n.type_only => {
                for spec in &n.specifiers {
                    let ExportSpecifier::Named(s) = spec else { continue };
                    if s.is_type_only || export_name(s.exported.as_ref().unwrap_or(&s.orig)) != name {
                        continue;
                    }
                    let orig = export_name(&s.orig);
                    return exported(match &n.src {
                        Some(src) => follow(resolvers, file, src, &orig, seen),
                        None => binding(resolvers, file, module, &orig, seen),
                    });
                }
            }
            ModuleDecl::ExportDecl(e) => {
                if let Some(action) = decl_is_action(&e.decl, name) {
                    return if action { Found::Action } else { Found::Internal };
                }
            }
            ModuleDecl::ExportDefaultExpr(e) if name == "default" => {
                return exported(match &*e.expr {
                    Expr::Ident(id) => binding(resolvers, file, module, &id.sym, seen),
                    expr if expr_is_action(expr) => Found::Action,
                    _ => Found::Internal,
                });
            }
            ModuleDecl::ExportDefaultDecl(d) if name == "default" => {
                let action = matches!(&d.decl, DefaultDecl::Fn(f) if fn_is_action(&f.function));
                return if action { Found::Action } else { Found::Internal };
            }
            _ => {}
        }
    }
    Found::Internal
}

/// A top-level binding of the module: imported from another one, or declared here
fn binding(
    resolvers: &LayerResolvers,
    file: &Path,
    module: &Module,
    local: &str,
    seen: &mut HashSet<(PathBuf, String)>,
) -> Found {
    for item in &module.body {
        match item {
            ModuleItem::ModuleDecl(ModuleDecl::Import(import)) if !import.type_only => {
                for spec in &import.specifiers {
                    let imported = match spec {
                        ImportSpecifier::Named(n) if !n.is_type_only && *n.local.sym == *local => {
                            n.imported.as_ref().map(export_name).unwrap_or_else(|| local.to_string())
                        }
                        ImportSpecifier::Default(d) if *d.local.sym == *local => "default".to_string(),
                        // A whole module as one value
                        ImportSpecifier::Namespace(n) if *n.local.sym == *local => return Found::Internal,
                        _ => continue,
                    };
                    return follow(resolvers, file, &import.src, &imported, seen);
                }
            }
            ModuleItem::Stmt(Stmt::Decl(decl)) | ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl, .. })) => {
                if let Some(action) = decl_is_action(decl, local) {
                    return if action { Found::Action } else { Found::Internal };
                }
            }
            _ => {}
        }
    }
    Found::Internal
}

/// Whether `decl` declares `name`, and if so whether it is a function starting with `"use server"`
fn decl_is_action(decl: &Decl, name: &str) -> Option<bool> {
    match decl {
        Decl::Fn(f) if *f.ident.sym == *name => Some(fn_is_action(&f.function)),
        Decl::Class(c) if *c.ident.sym == *name => Some(false),
        Decl::Var(v) => v.decls.iter().find_map(|d| match &d.name {
            Pat::Ident(id) if *id.id.sym == *name => Some(d.init.as_deref().is_some_and(expr_is_action)),
            _ => None,
        }),
        _ => None,
    }
}

fn fn_is_action(function: &Function) -> bool {
    function.body.as_ref().is_some_and(|b| starts_with_use_server(&b.stmts))
}

fn expr_is_action(expr: &Expr) -> bool {
    match expr {
        Expr::Fn(f) => fn_is_action(&f.function),
        Expr::Arrow(a) => matches!(&*a.body, ArrowFunctionBody::FunctionBody(b) if starts_with_use_server(&b.stmts)),
        Expr::Paren(p) => expr_is_action(&p.expr),
        _ => false,
    }
}

fn starts_with_use_server(stmts: &[Stmt]) -> bool {
    matches!(stmts.first(), Some(Stmt::Expr(ExprStmt { expr, .. }))
        if matches!(&**expr, Expr::Lit(Lit::Str(s)) if s.value.to_string_lossy() == "use server"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Project(PathBuf);

    impl Project {
        fn new(tag: &str, files: &[(&str, &str)]) -> Project {
            let base = std::env::temp_dir().join(format!("com-action-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            let project = Project(base);
            project.write("app/tsconfig.json", r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./*"]}}}"#);
            for (path, code) in files {
                project.write(path, code);
            }
            project
        }

        fn write(&self, path: &str, code: &str) {
            let file = self.0.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, code).unwrap();
        }

        fn find(&self, file: &str, action: &str) -> Option<ActionTarget> {
            let root = self.0.join("app");
            find_action(&root, &root.join(file), action)
        }
    }

    impl Drop for Project {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const ACTIONS: &str = "// comment\n'use server';\nexport async function list() {}\nexport const save = async () => {};\nexport default async function main() {}";
    const REPO: &str = "export async function wipe() {}\nexport class Refund { async execute() {} }\nexport default async function hidden() {}";

    #[test]
    fn follows_every_kind_of_re_export() {
        let p = Project::new(
            "allow",
            &[
                ("app/modules/shop/presentation/a.ts", ACTIONS),
                ("app/modules/shop/star.ts", "export * from './presentation/a';"),
                ("app/modules/shop/index.ts", "import { save as keep } from '@/modules/shop/presentation/a';\nimport main from './presentation/a';\nexport * from './star';\nexport { list as renamed } from './presentation/a';\nexport { keep, main };\nexport { default } from './presentation/a';"),
                ("app/modules/obj/presentation/c.ts", "'use server';\nconst api = { async run() {} };\nexport default api;"),
                ("app/modules/obj/index.ts", "import api from './presentation/c';\nexport default api;"),
                ("app/lib/inline.ts", "export async function act() { 'use server'; }\nexport const arrow = async () => { \"use server\"; };\nexport async function plain() {}\nasync function later() { 'use server'; }\nexport { later };"),
            ],
        );
        for name in ["list", "save", "renamed", "keep", "main", "default"] {
            assert_eq!(p.find("modules/shop/index.ts", name), Some(ActionTarget::Export), "{name}");
        }
        assert_eq!(p.find("modules/obj/index.ts", "run"), Some(ActionTarget::DefaultMethod));
        for name in ["act", "arrow", "later"] {
            assert_eq!(p.find("lib/inline.ts", name), Some(ActionTarget::Export), "{name}");
        }
        assert_eq!(p.find("lib/inline.ts", "plain"), None);
    }

    #[test]
    fn refuses_internal_code() {
        let p = Project::new(
            "deny",
            &[
                ("outside.ts", ACTIONS),
                ("app/modules/shop/presentation/a.ts", ACTIONS),
                ("app/modules/shop/infrastructure/repo.ts", REPO),
                ("app/modules/shop/index.ts", "import { wipe } from './infrastructure/repo';\nimport * as everything from './presentation/a';\nexport * from './presentation/a';\nexport * from './infrastructure/repo';\nexport { wipe, everything };\nexport { Refund as list2 } from './infrastructure/repo';"),
                // The same name in two `export *`: refused, whichever the runtime picks
                ("app/modules/twice/index.ts", "export * from '../shop/presentation/a';\nexport * from './other';"),
                ("app/modules/twice/other.ts", "export async function list() {}"),
                // An internal export never falls back to the default export
                ("app/modules/mixed/index.ts", "export async function secret() {}\nexport { default } from '../shop/presentation/a';"),
                ("app/modules/text/index.ts", "const a = 1;\n'use server';\nexport async function late() {}"),
                ("app/modules/client/index.ts", "'use client';\nexport async function ui() {}"),
                ("app/modules/loop/a.ts", "export * from './b';"),
                ("app/modules/loop/b.ts", "export * from './a';"),
                ("app/.nata/core.ts", ACTIONS),
                ("app/node_modules/pkg/index.js", ACTIONS),
            ],
        );
        for (file, name) in [
            ("modules/shop/infrastructure/repo.ts", "wipe"),
            ("modules/shop/infrastructure/repo.ts", "Refund"),
            ("modules/shop/infrastructure/repo.ts", "default"),
            ("modules/shop/infrastructure/repo.ts", "unknown"),
            ("modules/shop/index.ts", "wipe"),
            ("modules/shop/index.ts", "Refund"),
            ("modules/shop/index.ts", "list2"),
            ("modules/shop/index.ts", "everything"),
            ("modules/twice/index.ts", "list"),
            ("modules/mixed/index.ts", "secret"),
            ("modules/text/index.ts", "late"),
            ("modules/client/index.ts", "ui"),
            ("modules/loop/a.ts", "x"),
            (".nata/core.ts", "list"),
            ("node_modules/pkg/index.js", "list"),
            ("../outside.ts", "list"),
            ("modules/../../outside.ts", "list"),
            ("tsconfig.json", "default"),
        ] {
            assert_eq!(p.find(file, name), None, "{file} {name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_out_of_the_project() {
        let p = Project::new("link", &[("outside.ts", ACTIONS)]);
        std::os::unix::fs::symlink(p.0.join("outside.ts"), p.0.join("app/link.ts")).unwrap();
        assert_eq!(p.find("link.ts", "list"), None);
    }
}
