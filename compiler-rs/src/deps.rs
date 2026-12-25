//! Browser builds of npm dependencies, served from `/_nata/deps/<specifier>` (replaces esm.sh).
//!
//! - The package comes from the project's `node_modules`, so client and server run the same version
//!   and `com dev` works offline. A package that is not installed yet is added with `bun add`
//!   (Bun's global cache makes this fast and usually offline-capable).
//! - Each specifier is bundled once by the bundler process (deps_process.rs: Bun.build, or Rolldown
//!   with `COM_BUNDLER=rolldown`; CJS converted to ESM with named exports) into `.nata/deps/<name>@<version>/<subpath>.js`,
//!   a hard link to the machine-wide copy in `~/.com/cache/deps/` that other projects reuse (cleared
//!   with `com cache clean`); every other bare import inside it stays
//!   external and points back to `/_nata/deps/...`, so each package (React especially) exists once.
//! - If the package cannot be installed (offline) the request falls back to esm.sh; a package npm does
//!   not have is an error that names it.

use axum::body::Bytes;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

type FileStamp = (u64, u128);

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    Some((meta.len(), mtime))
}

/// `@scope/pkg/sub/path` -> (`@scope/pkg`, `sub/path`)
pub fn split_specifier(spec: &str) -> (String, String) {
    let spec = spec.trim_start_matches('/');
    let mut parts = spec.splitn(if spec.starts_with('@') { 3 } else { 2 }, '/');
    let name = if spec.starts_with('@') {
        let scope = parts.next().unwrap_or("");
        let pkg = parts.next().unwrap_or("");
        format!("{scope}/{pkg}")
    } else {
        parts.next().unwrap_or("").to_string()
    };
    let subpath = parts.next().unwrap_or("").to_string();
    (name, subpath)
}

/// npm package names: lowercase URL-safe characters, optional scope; rejects path tricks
pub fn is_valid_specifier(spec: &str) -> bool {
    let (name, subpath) = split_specifier(spec);
    let name_ok = !name.is_empty()
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "@/._-".contains(c))
        && !name.starts_with('.')
        && name.matches('/').count() == usize::from(name.starts_with('@'));
    let subpath_ok = subpath.split('/').all(|seg| seg != ".." && seg != ".")
        && subpath.chars().all(|c| c.is_ascii_alphanumeric() || "/._-@".contains(c));
    name_ok && subpath_ok
}

pub fn installed_version(root: &Path, name: &str) -> Option<String> {
    static VERSIONS: OnceLock<Mutex<HashMap<PathBuf, (Option<FileStamp>, Option<String>)>>> = OnceLock::new();
    let pkg_json = crate::store::packages_dir(root).join(name).join("package.json");
    let stamp = file_stamp(&pkg_json);
    let cache = VERSIONS.get_or_init(Default::default);
    if let Some((cached_stamp, version)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&pkg_json) {
        if *cached_stamp == stamp {
            return version.clone();
        }
    }
    let version = if stamp.is_some() {
        std::fs::read_to_string(&pkg_json)
            .ok()
            .and_then(|manifest| serde_json::from_str::<serde_json::Value>(&manifest).ok())
            .and_then(|json| json.get("version")?.as_str().map(|v| v.to_string()))
    } else {
        None
    };
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(pkg_json, (stamp, version.clone()));
    version
}

/// Bumped whenever the bundler's output changes, so bundles cached by an older engine are rebuilt
/// (v5: older engines bundled a fake zmp-sdk written into node_modules; v6: re-export-only ESM files
/// such as victory-vendor/d3-shape were wrapped as CommonJS and lost their exports; v7: `#name` subpath
/// imports such as vfile's `#minpath` were left external and fetched from `/_nata/deps/#name`; v8: a file
/// a package exports as another specifier is imported from it, so `use-intl` and `use-intl/react` share
/// one React context; v9: likewise for wildcard exports imported by subpath, so `konva` and the
/// `konva/lib/Core.js` of react-konva share one Konva object; v10: on Windows the named exports of a
/// CommonJS file that re-exports another (react-server-dom-webpack/client.browser) were lost; v11: files
/// several entries of a package reach without it exporting them are shared, so react-aria's entries use
/// the same React contexts)
const BUNDLE_FORMAT: &str = "v12";

/// Where the bundled module for `spec` at `version` is cached
pub fn cache_path(root: &Path, spec: &str, version: &str) -> PathBuf {
    let (name, subpath) = split_specifier(spec);
    let file = if subpath.is_empty() { "index".to_string() } else { subpath.replace('/', "__") };
    root.join(".nata")
        .join("deps")
        .join(BUNDLE_FORMAT)
        .join(format!("{}@{}", name.replace('/', "__"), version))
        .join(format!("{file}.js"))
}

/// The machine-wide copy of a bundle (`~/.com/cache/deps/...`, see `com cache`): every project with the
/// same package version reuses it instead of bundling again. The bundler may add a fingerprint to the
/// name (bundles whose shape depends on the project, see `packageEntries` in deps_bundler.ts)
pub fn shared_cache_path(spec: &str, version: &str) -> PathBuf {
    let (name, subpath) = split_specifier(spec);
    let file = if subpath.is_empty() { "index".to_string() } else { subpath.replace('/', "__") };
    crate::framework_react::com_home()
        .join("cache")
        .join("deps")
        .join(BUNDLE_FORMAT)
        .join(format!("{}@{}", name.replace('/', "__"), version))
        .join(format!("{file}.js"))
}

/// esm.sh URL used when a package cannot be installed locally
pub fn esm_sh_url(spec: &str) -> String {
    format!("https://esm.sh/{spec}?external=react,react-dom")
}

/// Installs of one project. They all rewrite package.json, the lockfile and the links, so they run one
/// at a time (several `com pkg add` at once lost each other's entries); names asked for while one runs go
/// together in the next.
#[derive(Default)]
struct ProjectInstalls {
    running: tokio::sync::Mutex<()>,
    /// Package names, and whether the worker restarts once they are there
    waiting: Mutex<Vec<(String, bool)>>,
    failed: Mutex<Vec<InstallFailure>>,
    /// package.json as the last install (or the start of `com dev`) left it, see `manifest_changed`
    manifest: Mutex<Option<serde_json::Value>>,
}

fn project_installs(root: &Path) -> Arc<ProjectInstalls> {
    static INSTALLS: OnceLock<Mutex<HashMap<PathBuf, Arc<ProjectInstalls>>>> = OnceLock::new();
    let root = crate::rpc::canonicalize(&root).unwrap_or_else(|_| root.to_path_buf());
    INSTALLS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).entry(root).or_default().clone()
}

/// How long the requests of a page that starts loading are gathered into one install
const GATHER_INSTALLS: Duration = Duration::from_millis(60);
/// An install that never ends must not block every later one (the CLI has shorter limits per step)
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
/// A failed install (offline, registry down) is tried again by the next request after this
const RETRY_FAILED: Duration = Duration::from_secs(30);
/// …and a package npm does not have after this (or once package.json changes)
const RETRY_NOT_FOUND: Duration = Duration::from_secs(300);

static INSTALLS_RUNNING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Whether a package install runs now: requests in the worker may be waiting for it
pub fn install_running() -> bool {
    INSTALLS_RUNNING.load(std::sync::atomic::Ordering::SeqCst) > 0
}

static INSTALLS_STARTED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn installs_started() -> usize {
    INSTALLS_STARTED.load(std::sync::atomic::Ordering::SeqCst)
}

/// Why a package could not be installed
#[derive(Debug, Clone)]
pub struct InstallFailure {
    /// `name`, or `name@version` for a version asked for exactly
    pub spec: String,
    at: Instant,
    /// For the person looking at the page
    pub message: String,
    /// npm answered that this very package does not exist
    pub not_found: bool,
    /// A module on the server needs it: pages fail without it
    server: bool,
}

impl InstallFailure {
    fn expired(&self) -> bool {
        self.at.elapsed() >= if self.not_found { RETRY_NOT_FOUND } else { RETRY_FAILED }
    }
}

fn failed_recently(installs: &ProjectInstalls, spec: &str) -> bool {
    installs.failed.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|f| f.spec == spec && !f.expired())
}

/// The failed install of `name`, if its last attempt failed
pub fn failure_of(root: &Path, name: &str) -> Option<InstallFailure> {
    let installs = project_installs(root);
    let failed = installs.failed.lock().unwrap_or_else(|e| e.into_inner());
    failed.iter().find(|f| split_version(&f.spec).0 == name).cloned()
}

/// The first install that failed and was not repaired since
pub fn first_failure(root: &Path) -> Option<InstallFailure> {
    project_installs(root).failed.lock().unwrap_or_else(|e| e.into_inner()).first().cloned()
}

/// `react@19.3.0` → (`react`, `19.3.0`), `@scope/pkg` → (`@scope/pkg`, none)
fn split_version(spec: &str) -> (&str, Option<&str>) {
    match spec.char_indices().skip(1).find(|(_, c)| *c == '@') {
        Some((at, _)) => (&spec[..at], Some(&spec[at + 1..])),
        None => (spec, None),
    }
}

/// Whether `spec` (`name` or `name@version`) is installed
fn present(root: &Path, spec: &str) -> bool {
    let (name, version) = split_version(spec);
    match (installed_version(root, name), version) {
        (Some(installed), Some(version)) => installed == version,
        (installed, _) => installed.is_some(),
    }
}

const DEPENDENCIES: [&str; 3] = ["dependencies", "devDependencies", "optionalDependencies"];

fn read_manifest(root: &Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(root.join("package.json")).ok()?).ok()
}

/// Whether package.json already asks for `spec`: then what it declares is installed. Adding it again
/// would move it to the latest version (`react` ahead of `react-dom`, and no page renders)
fn declared(manifest: &serde_json::Value, spec: &str) -> bool {
    let (name, version) = split_version(spec);
    DEPENDENCIES
        .iter()
        .filter_map(|k| manifest[*k][name].as_str())
        .any(|range| version.is_none_or(|v| v == range))
}

/// Installs `name` with `bun add` unless it is already present; returns the installed version.
/// Concurrent requests wait for a single install; a failed one is not retried for a while (the esm.sh
/// fallback is used instead).
pub async fn ensure_installed(root: &Path, name: &str) -> Option<String> {
    install(root, name, true).await
}

/// `ensure_installed` for a module the worker is waiting on (module_server.rs): the worker is not
/// restarted, since it is in the middle of loading that module and has cached no failure yet
pub async fn ensure_installed_for_worker(root: &Path, name: &str) -> Option<String> {
    let version = install(root, name, false).await;
    if version.is_none() {
        let installs = project_installs(root);
        for failure in installs.failed.lock().unwrap_or_else(|e| e.into_inner()).iter_mut().filter(|f| f.spec == name) {
            failure.server = true;
        }
    }
    version
}

async fn install(root: &Path, name: &str, restart_worker: bool) -> Option<String> {
    if let Some(version) = installed_version(root, name) {
        return Some(version);
    }
    let installs = project_installs(root);
    if failed_recently(&installs, name) {
        return None;
    }
    installs.waiting.lock().unwrap_or_else(|e| e.into_inner()).push((name.to_string(), restart_worker));
    // A task of its own: the request is dropped when the browser reloads, and the install must keep the
    // lock until it ends
    let task = tokio::spawn(install_waiting(installs, root.to_path_buf(), name.to_string(), restart_worker));
    let _ = task.await;
    installed_version(root, name)
}

/// Installs every name waiting, unless an install before this one took `name` along
async fn install_waiting(installs: Arc<ProjectInstalls>, root: PathBuf, name: String, restart_worker: bool) {
    let guard = installs.running.lock().await;
    let is_waiting = || installs.waiting.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|(n, _)| *n == name);
    if !is_waiting() {
        return;
    }
    tokio::time::sleep(GATHER_INSTALLS).await;
    let batch = std::mem::take(&mut *installs.waiting.lock().unwrap_or_else(|e| e.into_inner()));
    let mut names: Vec<String> = Vec::new();
    for (name, _) in &batch {
        if !names.contains(name) && !present(&root, name) && !failed_recently(&installs, name) {
            names.push(name.clone());
        }
    }
    if names.is_empty() {
        return;
    }
    let done = add_packages(&installs, &root, names, false).await;
    // Before the restart: requests it waits for may be waiting to install something themselves
    drop(guard);
    if done.installed && restart_worker {
        crate::worker_pool::restart(&root).await;
    } else if done.installed && (done.retried || batch.iter().any(|(_, restart)| *restart)) {
        // The worker itself waits for this install: it restarts once that request has ended
        tokio::spawn(async move { crate::worker_pool::restart(&root).await });
    }
}

struct Added {
    installed: bool,
    /// Some had failed before: the worker may remember that
    retried: bool,
}

/// Installs `specs` in one command, with `ProjectInstalls::running` held. npm refuses the whole command
/// for one unknown package: the others are then installed without it.
async fn add_packages(installs: &ProjectInstalls, root: &Path, specs: Vec<String>, dev: bool) -> Added {
    let mut left = specs;
    let mut added = Added { installed: false, retried: false };
    let before = read_manifest(root).unwrap_or_default();
    let mut installed: Vec<(String, String)> = Vec::new();
    while !left.is_empty() {
        crate::term::event(&format!("Installing {}...", left.join(", ")));
        let started = std::time::Instant::now();
        let manifest = read_manifest(root).unwrap_or_default();
        let new: Vec<&str> = left.iter().map(String::as_str).filter(|spec| !declared(&manifest, spec)).collect();
        let command = if new.is_empty() { install_command(root) } else { add_command(root, &new, dev) };
        let output = run_install(command, root).await;
        let (done, missing): (Vec<String>, Vec<String>) = left.into_iter().partition(|spec| present(root, spec));
        if !done.is_empty() {
            let names: Vec<String> = done.iter().map(|s| format!("{}@{}", split_version(s).0, installed_version(root, split_version(s).0).unwrap_or_default())).collect();
            crate::term::success(&format!("Installed {} in {}", names.join(", "), crate::term::format_ms(started.elapsed().as_secs_f64() * 1000.0)));
            // The resolvers may have cached a failed resolution of these packages
            crate::resolver::oxc::invalidate(root);
            let mut failed = installs.failed.lock().unwrap_or_else(|e| e.into_inner());
            added.installed = true;
            added.retried |= failed.iter().any(|f| done.contains(&f.spec));
            failed.retain(|f| !done.contains(&f.spec));
            installed.extend(done.iter().map(|s| split_version(s).0).filter_map(|name| Some((name.to_string(), installed_version(root, name)?))));
        }
        if missing.is_empty() {
            break;
        }
        let problems = install_problems(&output);
        let (bad, rest): (Vec<String>, Vec<String>) =
            missing.into_iter().partition(|spec| problems.iter().any(|p| p.package() == split_version(spec).0));
        // Nothing to try again without: the failure is everyone's (offline, or a wrong entry of package.json)
        let (bad, rest) = if bad.is_empty() { (rest, Vec::new()) } else { (bad, rest) };
        note_failures(installs, &bad, &problems, &output);
        left = rest;
    }
    // Someone else may have edited the file meanwhile: that change is for `manifest_changed` to install
    if let Some(after) = read_manifest(root) {
        let mut known = installs.manifest.lock().unwrap_or_else(|e| e.into_inner());
        if known.as_ref().is_none_or(|known| only_added(known, &before, &after, &installed)) {
            *known = Some(manifest_state(after));
        }
    }
    added
}

/// Whether `after` differs from the state `known` only by the entries of the packages just `installed` (name
/// and version), which the install wrote (`^version`), or found in the file `before` it
fn only_added(known: &serde_json::Value, before: &serde_json::Value, after: &serde_json::Value, installed: &[(String, String)]) -> bool {
    let own: Vec<&str> = installed
        .iter()
        .filter(|(name, version)| {
            DEPENDENCIES.iter().all(|k| {
                let entry = &after[*k][name.as_str()];
                *entry == before[*k][name.as_str()] || entry.as_str().is_some_and(|range| range.trim_start_matches('^') == version)
            })
        })
        .map(|(name, _)| name.as_str())
        .collect();
    let others = |state: serde_json::Value| {
        let mut state = state;
        for key in DEPENDENCIES {
            let Some(entries) = state.get_mut(key).and_then(|v| v.as_object_mut()) else { continue };
            entries.retain(|name, _| !own.contains(&name.as_str()));
            if entries.is_empty() {
                state.as_object_mut().map(|fields| fields.remove(key));
            }
        }
        state
    };
    others(known.clone()) == others(manifest_state(after.clone()))
}

/// Runs an install command; returns what it printed, without colors and progress. `None` when the project
/// is on the shared store and the CLI is unknown
async fn run_install(command: Option<crate::platform::process::Command>, root: &Path) -> String {
    let Some(mut cmd) = command else {
        return "the com CLI was not found (run `com pkg install`)".to_string();
    };
    // The CLI reports to stdout, `bun add` to stderr
    cmd.current_dir(root).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    crate::worker_pool::apply_runner_env(&mut cmd, root);
    INSTALLS_RUNNING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    INSTALLS_STARTED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let result = tokio::time::timeout(INSTALL_TIMEOUT, cmd.output()).await;
    INSTALLS_RUNNING.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    match result {
        Ok(Ok(out)) => plain_output(&format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))),
        Ok(Err(e)) => e.to_string(),
        Err(_) => format!("did not finish in {}s", INSTALL_TIMEOUT.as_secs()),
    }
}

/// Command output as text: no escape sequences, spinner frames or repeated lines
fn plain_output(text: &str) -> String {
    static ESCAPES: OnceLock<regex::Regex> = OnceLock::new();
    let text = ESCAPES.get_or_init(|| regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").unwrap()).replace_all(text, "");
    let mut lines: Vec<&str> = Vec::new();
    for line in text.split(['\n', '\r']).map(str::trim) {
        // Spinner frames are braille characters
        if !line.is_empty() && !line.starts_with(|c| ('\u{2800}'..='\u{28ff}').contains(&c)) && !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.join("\n")
}

/// What npm said about a package
#[derive(Debug, PartialEq)]
enum InstallProblem {
    NotFound(String),
    NoVersion(String, String),
}

impl InstallProblem {
    fn package(&self) -> &str {
        match self {
            InstallProblem::NotFound(name) | InstallProblem::NoVersion(name, _) => name,
        }
    }

    fn message(&self) -> String {
        match self {
            InstallProblem::NotFound(name) => format!("Gói \"{name}\" không có trên npm (404)"),
            InstallProblem::NoVersion(name, range) => format!("Gói \"{name}\" không có phiên bản \"{range}\" trên npm"),
        }
    }
}

fn install_problems(output: &str) -> Vec<InstallProblem> {
    static NOT_FOUND: OnceLock<regex::Regex> = OnceLock::new();
    static NO_VERSION: OnceLock<regex::Regex> = OnceLock::new();
    // error: GET https://registry.npmjs.org/@scope%2fname - 404
    let not_found = NOT_FOUND.get_or_init(|| regex::Regex::new(r"GET \S+?/((?:@[^/\s%]+(?:/|%2[fF]))?[^/\s%@]+) - 404").unwrap());
    // error: No version matching "^99.0.0" found for specifier "clsx" (but package exists)
    let no_version = NO_VERSION.get_or_init(|| regex::Regex::new(r#"No version matching "([^"]+)" found for specifier "([^"]+)""#).unwrap());
    not_found
        .captures_iter(output)
        .map(|c| InstallProblem::NotFound(c[1].replace("%2f", "/").replace("%2F", "/")))
        .chain(no_version.captures_iter(output).map(|c| InstallProblem::NoVersion(c[2].to_string(), c[1].to_string())))
        .collect()
}

/// Remembers why `specs` could not be installed, and says it in the log
fn note_failures(installs: &ProjectInstalls, specs: &[String], problems: &[InstallProblem], output: &str) {
    const OFFLINE: [&str; 8] = ["ConnectionRefused", "FailedToOpenSocket", "ENOTFOUND", "Timeout", "did not finish", "did not answer", "Unable to connect", "ConnectionClosed"];
    // The lines that say what went wrong, not every step before them
    let errors: Vec<&str> = output.lines().filter(|l| l.starts_with("error") || l.contains(" 404")).collect();
    let detail = if errors.is_empty() { output.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect() } else { errors };
    let detail = detail.into_iter().take(4).collect::<Vec<_>>().join(" · ");
    let mut failed = installs.failed.lock().unwrap_or_else(|e| e.into_inner());
    for spec in specs {
        let name = split_version(spec).0;
        let own = problems.iter().find(|p| p.package() == name);
        let message = match own.or(problems.first()) {
            Some(problem) => problem.message(),
            None if OFFLINE.iter().any(|word| output.contains(word)) => format!("Chưa tải được gói \"{name}\" từ npm: máy chưa vào được mạng, hoặc npm không trả lời"),
            None => format!("Chưa cài được gói \"{name}\""),
        };
        crate::term::warn(&format!("Could not install {spec}: {}", if detail.is_empty() { "no reason given" } else { &detail }));
        let server = failed.iter().any(|f| f.spec == *spec && f.server);
        failed.retain(|f| f.spec != *spec);
        failed.push(InstallFailure {
            spec: spec.clone(),
            at: Instant::now(),
            message,
            not_found: matches!(own, Some(InstallProblem::NotFound(_))),
            server,
        });
    }
}

/// Tries again the packages server modules lack, once their failure is old enough: the worker remembers a
/// module that failed to load, and would never ask for them itself
pub async fn retry_server_packages(root: &Path) {
    let due: Vec<String> = {
        let installs = project_installs(root);
        let failed = installs.failed.lock().unwrap_or_else(|e| e.into_inner());
        let due = failed.iter().filter(|f| f.server && f.expired() && split_version(&f.spec).1.is_none()).map(|f| f.spec.clone());
        // Only what a file still imports: the page waits for the install. After a restart no file is known,
        // and the new worker asks by itself
        let graph = crate::module_graph::for_root(root);
        let graph = graph.read().unwrap_or_else(|e| e.into_inner());
        due.filter(|name| graph.needs_package(name)).collect()
    };
    futures_util::future::join_all(due.iter().map(|name| install(root, name, true))).await;
}

/// What packages and their resolution depend on in package.json, whatever the formatting
fn manifest_state(mut manifest: serde_json::Value) -> serde_json::Value {
    const UNRELATED: [&str; 5] = ["name", "version", "description", "private", "scripts"];
    if let Some(fields) = manifest.as_object_mut() {
        fields.retain(|key, _| !UNRELATED.contains(&key.as_str()));
    }
    manifest
}

/// Called when `com dev` starts watching: later changes of package.json are compared with this one
pub fn watch_manifest(root: &Path) {
    if let Some(manifest) = read_manifest(root) {
        *project_installs(root).manifest.lock().unwrap_or_else(|e| e.into_inner()) = Some(manifest_state(manifest));
    }
}

/// package.json was written: installs what it declares now. Returns `false` when nothing changed since the
/// engine's own last install, which writes the file too (`com pkg add`).
pub async fn manifest_changed(root: &Path) -> bool {
    let installs = project_installs(root);
    // An install in progress is what wrote it, most of the time: it remembers the result before it ends
    let _guard = installs.running.lock().await;
    // Read once: an edit made while this install runs is a change of its own. `None` while the file is being
    // written, or not valid JSON
    let Some(manifest) = read_manifest(root) else { return false };
    let state = manifest_state(manifest.clone());
    if installs.manifest.lock().unwrap_or_else(|e| e.into_inner()).as_ref() == Some(&state) {
        return false;
    }
    crate::term::event("package.json changed, installing its packages...");
    let output = run_install(install_command(root), root).await;
    installs.failed.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let missing: Vec<String> = ["dependencies", "devDependencies"]
        .iter()
        .flat_map(|k| manifest[*k].as_object().into_iter().flatten().map(|(name, _)| name.clone()))
        .filter(|name| !present(root, name))
        .collect();
    if !missing.is_empty() {
        note_failures(&installs, &missing, &install_problems(&output), &output);
    }
    *installs.manifest.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
    true
}

/// `bun add` (`node_modules`), or `com pkg add` for a project on the shared store; `None` when the
/// project is on the store and the CLI is unknown
fn add_command(root: &Path, specs: &[&str], dev: bool) -> Option<crate::platform::process::Command> {
    if crate::store::uses_store(root) {
        return crate::store::add_command(root, specs, dev);
    }
    let mut cmd = crate::rpc::bun_command();
    cmd.arg("add");
    if dev {
        cmd.arg("-d");
    }
    cmd.args(specs);
    Some(cmd)
}

/// `bun install`, or `com pkg install` on the shared store: what package.json declares, at its versions
fn install_command(root: &Path) -> Option<crate::platform::process::Command> {
    if crate::store::uses_store(root) {
        return crate::store::install_command(root);
    }
    let mut cmd = crate::rpc::bun_command();
    cmd.arg("install");
    Some(cmd)
}

/// Installs the specs (`name` or `name@version`) that are missing, all in one command, then restarts the
/// worker; returns whether all of them are there
async fn ensure_specs(root: &Path, specs: Vec<String>, dev: bool) -> bool {
    let missing = |installs: &ProjectInstalls| -> Vec<String> {
        specs.iter().filter(|s| !present(root, s) && !failed_recently(installs, s)).cloned().collect()
    };
    let installs = project_installs(root);
    if missing(&installs).is_empty() {
        return specs.iter().all(|s| present(root, s));
    }
    let (root_buf, wanted) = (root.to_path_buf(), specs.clone());
    let task = tokio::spawn(async move {
        let guard = installs.running.lock().await;
        let left: Vec<String> = wanted.into_iter().filter(|s| !present(&root_buf, s) && !failed_recently(&installs, s)).collect();
        let added = add_packages(&installs, &root_buf, left, dev).await;
        drop(guard);
        if added.installed {
            crate::worker_pool::restart(&root_buf).await;
        }
    });
    let _ = task.await;
    specs.iter().all(|s| present(root, s))
}

/// Installs `name@version` unless exactly that version is present (packages that must match another
/// package's version, like `react-server-dom-webpack` and `react`)
pub async fn ensure_version(root: &Path, name: &str, version: &str) -> bool {
    ensure_specs(root, vec![format!("{name}@{version}")], false).await
}

/// Installs build-time packages (e.g. Tailwind) as devDependencies, all in one `bun add -d`;
/// returns whether all of them are installed afterwards.
pub async fn ensure_dev_packages(root: &Path, names: &[&str]) -> bool {
    ensure_specs(root, names.iter().map(|n| n.to_string()).collect(), true).await
}

/// ETag from the bundle's content, not the package version: when the bundler changes, browsers must
/// not get `304 Not Modified` for a module they cached from an older (possibly broken) build
pub fn content_etag(code: &str) -> String {
    format!("\"{}\"", &blake3::hash(code.as_bytes()).to_hex()[..20])
}

/// `COM_DEPS_PROD=1` serves the production builds of dependencies (React without its development
/// checks, minified): what a production build ships. For measuring client JavaScript size only
/// (`scripts/bench.ts`): the dev server still renders with React's development builds, whose Flight
/// payload the production client does not read, so pages do not hydrate in this mode. `com build`
/// (ROADMAP P3) builds both sides for production.
pub fn deps_node_env() -> &'static str {
    if crate::mode::is_production() || matches!(std::env::var("COM_DEPS_PROD").as_deref(), Ok("1") | Ok("true")) {
        "production"
    } else {
        "development"
    }
}

pub enum DepResult {
    /// Bundled module source plus an ETag for conditional requests
    Module { code: Bytes, etag: String },
    /// Client already has the current bundle (`If-None-Match` matched)
    NotModified { etag: String },
    /// Package unavailable locally: redirect the browser here
    Fallback(String),
    Error(String),
    /// npm has no such package: what the module importing it shows
    NotFound(crate::swc_compiler::CompileError),
}

/// `message` with the file and line that import the package `name`
pub fn not_found_error(root: &Path, name: &str, message: String) -> crate::swc_compiler::CompileError {
    let importer = crate::module_graph::for_root(root).read().unwrap_or_else(|e| e.into_inner()).importer_of_package(name);
    let Some(importer) = importer else {
        return crate::swc_compiler::CompileError { file: name.to_string(), message, line: None, column: None, frame: String::new() };
    };
    let root = crate::rpc::canonicalize(&root).unwrap_or_else(|_| root.to_path_buf());
    let source = std::fs::read_to_string(&importer).unwrap_or_default();
    let file = crate::swc_compiler::module::relative(&root, &importer);
    let line = import_line(&source, name);
    crate::swc_compiler::CompileError {
        message: format!("{message} ({file}{})", line.map(|n| format!(":{n}")).unwrap_or_default()),
        file,
        line,
        column: line.map(|_| 1),
        frame: line.map(|n| crate::term::code_frame(&source, n, 1, 2)).unwrap_or_default(),
    }
}

/// The line (from 1) of `source` with the import of `spec`
pub fn import_line(source: &str, spec: &str) -> Option<usize> {
    let quoted = |line: &str| ['"', '\''].iter().any(|q| line.contains(&format!("{q}{spec}{q}")) || line.contains(&format!("{q}{spec}/")));
    source.lines().position(quoted).map(|at| at + 1)
}

/// Bounded in-memory cache of bundled dependencies:
/// - `etags` stores only `(stamp, etag)` (~64 bytes/entry) so `304 Not Modified` checks avoid reading
///   and hashing large bundles (e.g. `react-dom` ~590 KB) from disk.
/// - `bodies` caches hot bundle bytes up to `MAX_BODY_BYTES` (4 MB) for zero-copy `200 OK` responses.
#[derive(Default)]
struct DepMemCache {
    etags: HashMap<PathBuf, (FileStamp, String)>,
    bodies: HashMap<PathBuf, (FileStamp, Bytes)>,
    order: VecDeque<PathBuf>,
    total_bytes: usize,
}

const MAX_DEP_BODY_BYTES: usize = 4 * 1024 * 1024;

fn dep_mem_cache() -> &'static Mutex<DepMemCache> {
    static CACHE: OnceLock<Mutex<DepMemCache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Drops cached dependency JS bodies when the dev server is idle to free RAM while keeping the tiny
/// `etags` map (~64 bytes/entry) so `304 Not Modified` revalidations stay instant.
pub fn evict_idle_bodies() {
    let mut cache = dep_mem_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.bodies.clear();
    cache.order.clear();
    cache.total_bytes = 0;
}

/// Per-output-file lock to coalesce concurrent bundle requests for the same dependency
fn bundle_locks() -> &'static Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

fn cache_dep_entry(path: &Path, stamp: FileStamp, etag: &str, bytes: Bytes) {
    let mut cache = dep_mem_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.etags.insert(path.to_path_buf(), (stamp, etag.to_string()));
    if bytes.len() <= MAX_DEP_BODY_BYTES {
        if let Some((_, old)) = cache.bodies.remove(path) {
            cache.total_bytes = cache.total_bytes.saturating_sub(old.len());
        }
        while cache.total_bytes + bytes.len() > MAX_DEP_BODY_BYTES {
            let Some(oldest) = cache.order.pop_front() else { break };
            if let Some((_, old)) = cache.bodies.remove(&oldest) {
                cache.total_bytes = cache.total_bytes.saturating_sub(old.len());
            }
        }
        cache.total_bytes += bytes.len();
        cache.bodies.insert(path.to_path_buf(), (stamp, bytes));
        cache.order.push_back(path.to_path_buf());
    }
}

/// Produces the browser module for `spec`, building and caching it on first request
/// A browser request for `/_nata/deps/<spec>` (see `resolve_with`)
pub async fn resolve(root: &Path, spec: &str) -> DepResult {
    resolve_with(root, spec, Request::Browser, None).await
}

/// Like `resolve`, returning `DepResult::NotModified` without reading or hashing the bundle when
/// `if_none_match` matches the cached ETag for the current file stamp.
pub async fn resolve_conditional(root: &Path, spec: &str, if_none_match: Option<&str>) -> DepResult {
    resolve_with(root, spec, Request::Browser, if_none_match).await
}

/// Who asks for a bundle: the browser (first in the bundler's queue, may install the package, is
/// remembered for the next start) or a prefetch (behind it, only packages already installed)
#[derive(Clone, Copy, PartialEq, Eq)]
enum Request {
    Browser,
    Prefetch,
}

async fn resolve_with(root: &Path, spec: &str, request: Request, if_none_match: Option<&str>) -> DepResult {
    if !is_valid_specifier(spec) {
        return DepResult::Error(format!("Invalid package specifier: {spec}"));
    }
    let (name, _) = split_specifier(spec);
    // React itself may come from the framework (projects declaring React 18, see framework_react.rs)
    let framework_dir = crate::framework_react::PACKAGES
        .contains(&name.as_str())
        .then(|| crate::framework_react::active_modules_dir(root))
        .flatten();
    let version = match &framework_dir {
        Some(_) => crate::framework_react::package_version(root, &name),
        // A prefetch never installs: what a bundle imports but the project lacks waits for a request
        None if request == Request::Prefetch => installed_version(root, &name),
        None => ensure_installed(root, &name).await,
    };
    let Some(version) = version else {
        // npm has no such package: esm.sh neither, and its error names no import
        if let Some(failure) = failure_of(root, &name).filter(|f| f.not_found) {
            return DepResult::NotFound(not_found_error(root, &name, failure.message));
        }
        return DepResult::Fallback(esm_sh_url(spec));
    };
    // `import "swiper/css"`: a stylesheet without .css in its name, only known once the package is installed
    if name != spec {
        let resolved = crate::resolver::oxc::resolvers(root).resolve_from_root(crate::resolver::Layer::Client, spec);
        if resolved.is_some_and(|r| r.path.extension().is_some_and(|e| e == "css")) {
            return match crate::css_compiler::stylesheet::css_module_js(root, &format!("node_modules/{spec}")) {
                Ok(code) => DepResult::Module { etag: content_etag(&code), code: Bytes::from(code) },
                Err(message) => DepResult::Error(message),
            };
        }
    }
    let node_env = deps_node_env();
    // Production builds (smaller, no dev warnings) are cached apart from development ones
    let cache_version = if node_env == "production" { format!("{version}-prod") } else { version.clone() };
    let out_file = cache_path(root, spec, &cache_version);
    if let Some(stamp) = file_stamp(&out_file) {
        // Fast path: serve 304 or cached Bytes straight from RAM without reading/hashing the file
        let cached = {
            let cache = dep_mem_cache().lock().unwrap_or_else(|e| e.into_inner());
            let etag = cache.etags.get(&out_file).filter(|(s, _)| *s == stamp).map(|(_, e)| e.clone());
            let body = if etag.as_deref() == if_none_match {
                None
            } else {
                cache.bodies.get(&out_file).filter(|(s, _)| *s == stamp).map(|(_, b)| b.clone())
            };
            (etag, body)
        };
        if let Some(etag) = cached.0 {
            if if_none_match == Some(etag.as_str()) {
                return DepResult::NotModified { etag };
            }
            if let Some(code) = cached.1 {
                if request == Request::Browser {
                    remember_spec(root, spec);
                }
                return DepResult::Module { etag, code };
            }
        }
        if let Ok(code) = std::fs::read_to_string(&out_file) {
            if request == Request::Browser {
                remember_spec(root, spec);
            }
            prefetch_imports(root, spec, &code);
            let etag = content_etag(&code);
            let bytes = Bytes::from(code);
            cache_dep_entry(&out_file, stamp, &etag, bytes.clone());
            if if_none_match == Some(etag.as_str()) {
                return DepResult::NotModified { etag };
            }
            return DepResult::Module { etag, code: bytes };
        }
    }

    // Coalesce concurrent requests for the same unbundled dependency so only one bundle job runs
    let bundle_lock = bundle_locks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(out_file.clone())
        .or_default()
        .clone();
    let _bundle_guard = bundle_lock.lock().await;
    if let Some(stamp) = file_stamp(&out_file) {
        if let Ok(code) = std::fs::read_to_string(&out_file) {
            if request == Request::Browser {
                remember_spec(root, spec);
            }
            prefetch_imports(root, spec, &code);
            let etag = content_etag(&code);
            let bytes = Bytes::from(code);
            cache_dep_entry(&out_file, stamp, &etag, bytes.clone());
            if if_none_match == Some(etag.as_str()) {
                return DepResult::NotModified { etag };
            }
            return DepResult::Module { etag, code: bytes };
        }
    }

    let started = std::time::Instant::now();
    let started_at = std::time::SystemTime::now();
    let shared_file = shared_cache_path(spec, &cache_version);
    let mut input = serde_json::json!({
        "spec": spec,
        "outFile": out_file,
        "sharedFile": shared_file,
        "nodeEnv": node_env,
        "priority": request == Request::Browser,
    });
    if let Some(dir) = framework_dir.as_ref().and_then(|d| d.parent()) {
        input["resolveDir"] = serde_json::json!(dir);
    } else if crate::store::uses_store(root) {
        // Bun finds the store links as `node_modules` of this folder, with package `exports` (a
        // NODE_PATH lookup only reads `main`)
        input["resolveDir"] = serde_json::json!(crate::store::resolve_dir(root));
    }
    if let Some(module) = crate::deps_process::rolldown_module().await {
        input["rolldown"] = serde_json::json!(module);
    }
    // A bundle can take seconds (minutes on a phone in the browser): say it started, with the
    // progress of this session's bundles (`done/total`; prefetches add to the total as they are found)
    let browser = (request == Request::Browser).then(|| BundleGuard::new());
    crate::term::event(&format!("Bundling {spec}@{version} · {}", bundle_progress(false)));
    let installs_before = installs_started();
    let mut bundled = bundle(root, &input, request).await;
    if !out_file.is_file() && (install_running() || installs_started() != installs_before) {
        // Another package was being installed, which links them all again: this one was away for a moment
        drop(project_installs(root).running.lock().await);
        bundled = bundle(root, &input, request).await;
    }
    let errors = match bundled {
        Ok(errors) => errors,
        Err(e) => {
            if request == Request::Browser {
                crate::term::warn(&format!("No JavaScript runtime to bundle {spec} ({e}), loading it from esm.sh"));
            }
            return DepResult::Fallback(esm_sh_url(spec));
        }
    };
    match std::fs::read_to_string(&out_file) {
        Ok(code) => {
            // A link to the machine-wide copy keeps that copy's time: built earlier, by another project
            let reused = std::fs::metadata(&out_file).and_then(|m| m.modified()).is_ok_and(|t| t < started_at);
            BUNDLES_DONE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            drop(browser);
            let progress = bundle_progress(request == Request::Prefetch);
            if reused {
                crate::term::info(&format!("Reused {spec}@{version} from the shared cache · {progress}"));
            } else {
                crate::term::success(&format!(
                    "Prebundled {spec}@{version} in {} · {}",
                    crate::term::format_ms(started.elapsed().as_secs_f64() * 1000.0),
                    progress
                ));
            }
            if request == Request::Browser {
                remember_spec(root, spec);
            }
            prefetch_imports(root, spec, &code);
            let etag = content_etag(&code);
            let bytes = Bytes::from(code);
            if let Some(stamp) = file_stamp(&out_file) {
                cache_dep_entry(&out_file, stamp, &etag, bytes.clone());
            }
            DepResult::Module { etag, code: bytes }
        }
        Err(_) => DepResult::Error(format!("Could not bundle {spec}:\n{}", errors.trim())),
    }
}

/// The specs a bundle imports from other bundles (`/_nata/deps/<spec>`, spelled as `deps_handler` reads
/// them): the requests the browser makes once it has this bundle
pub fn imported_specs(code: &str) -> Vec<String> {
    const PREFIX: &str = "/_nata/deps/";
    let mut seen = HashSet::new();
    let mut specs = Vec::new();
    let mut rest = code;
    while let Some(at) = rest.find(PREFIX) {
        let after = &rest[at + PREFIX.len()..];
        let end = after.find(|c: char| matches!(c, '"' | '\'' | '`' | '?' | '#') || c.is_whitespace()).unwrap_or(after.len());
        let spec = after[..end].trim_end_matches(".js");
        if is_valid_specifier(spec) && seen.insert(spec) {
            specs.push(spec.to_string());
        }
        rest = &after[end..];
    }
    specs
}

/// Bundles finished in this session (built or linked), and browser requests bundling now
static BUNDLES_DONE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static BROWSER_BUNDLING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Counts a browser request in BROWSER_BUNDLING while it bundles
struct BundleGuard;

impl BundleGuard {
    fn new() -> Self {
        BROWSER_BUNDLING.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        BundleGuard
    }
}

impl Drop for BundleGuard {
    fn drop(&mut self) {
        BROWSER_BUNDLING.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

/// "done/total" of this session's bundles: finished, plus browser requests and prefetches still going
/// (`finishing`: a prefetch that just finished, still listed until its task ends)
fn bundle_progress(finishing: bool) -> String {
    use std::sync::atomic::Ordering::Relaxed;
    let done = BUNDLES_DONE.load(Relaxed);
    let prefetching = prefetch_state().lock().unwrap_or_else(|e| e.into_inner()).1.len();
    let pending = BROWSER_BUNDLING.load(Relaxed) + prefetching.saturating_sub(usize::from(finishing));
    format!("{done}/{}", done + pending)
}

/// Prefetch bookkeeping: (root, spec) whose imports were already sent to prefetch, and (root, spec)
/// being prefetched now
type PrefetchState = (HashSet<(PathBuf, String)>, HashSet<(PathBuf, String)>);

fn prefetch_state() -> &'static Mutex<PrefetchState> {
    static STATE: OnceLock<Mutex<PrefetchState>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

fn prefetch_enabled() -> bool {
    !matches!(std::env::var("COM_DEPS_PREFETCH").as_deref(), Ok("0") | Ok("false") | Ok("off"))
}

/// Bundles what `code` (the bundle of `spec`) imports before the browser asks for it: a cold page
/// otherwise discovers its dependencies one level at a time (a bundle, then what it imports…).
/// Once per spec and root; each import is bundled in the background (`prefetch`).
fn prefetch_imports(root: &Path, spec: &str, code: &str) {
    if !prefetch_enabled() {
        return;
    }
    let first = prefetch_state().lock().unwrap_or_else(|e| e.into_inner()).0.insert((root.to_path_buf(), spec.to_string()));
    if first {
        prefetch(root, imported_specs(code));
    }
}

/// Caps how many background prefetches run at once: packages like `date-fns` (245+ subpaths) or
/// `@base-ui/react` (100+ shared files) otherwise flood the bundler process all at once, letting the
/// tail of the queue hit its 120s timeout and fall back to hundreds of simultaneous Bun processes.
fn prefetch_limiter() -> &'static tokio::sync::Semaphore {
    static LIMITER: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    LIMITER.get_or_init(|| {
        let default_concurrency = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(4, 8);
        let concurrency = std::env::var("COM_DEPS_CONCURRENCY")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(default_concurrency);
        tokio::sync::Semaphore::new(concurrency)
    })
}

/// Bundles `specs` in the background (behind the browser's requests in the bundler's queue); a spec
/// already being prefetched is skipped. Its own imports follow (`prefetch_imports`).
pub fn prefetch(root: &Path, specs: Vec<String>) {
    if !prefetch_enabled() {
        return;
    }
    for spec in specs {
        let key = (root.to_path_buf(), spec.clone());
        if !prefetch_state().lock().unwrap_or_else(|e| e.into_inner()).1.insert(key.clone()) {
            continue;
        }
        let root = root.to_path_buf();
        // Boxed: `resolve_with` spawns this future, which runs `resolve_with`
        let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> = Box::pin(async move {
            let _permit = prefetch_limiter().acquire().await;
            let _ = resolve_with(&root, &spec, Request::Prefetch, None).await;
            prefetch_state().lock().unwrap_or_else(|e| e.into_inner()).1.remove(&key);
        });
        tokio::spawn(task);
    }
}

/// `.nata/deps/<format>/.specs`: the specs the browser asked for, one per line, bundled again first
/// when `com dev` starts (`prewarm`)
fn specs_file(root: &Path) -> PathBuf {
    root.join(".nata").join("deps").join(BUNDLE_FORMAT).join(".specs")
}

/// Adds `spec` to `specs_file`, once per root and spec
fn remember_spec(root: &Path, spec: &str) {
    static KNOWN: OnceLock<Mutex<HashMap<PathBuf, HashSet<String>>>> = OnceLock::new();
    let mut known = KNOWN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let set = known.entry(root.to_path_buf()).or_insert_with(|| {
        std::fs::read_to_string(specs_file(root)).map(|s| s.lines().map(str::to_string).collect()).unwrap_or_default()
    });
    if set.insert(spec.to_string()) {
        use std::io::Write;
        let file = specs_file(root);
        let _ = std::fs::create_dir_all(file.parent().unwrap_or(root));
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
            let _ = writeln!(f, "{spec}");
        }
    }
}

/// When `com dev` starts: bundles in the background what the project's pages asked for before
/// (`specs_file`) and React's entry points, so a page after a cache clear or an upgrade finds them
pub fn prewarm(root: &Path) {
    let mut specs: Vec<String> = ["react", "react/jsx-dev-runtime", "react-dom", "react-dom/client"].iter().map(|s| s.to_string()).collect();
    if let Ok(saved) = std::fs::read_to_string(specs_file(root)) {
        specs.extend(saved.lines().filter(|l| is_valid_specifier(l)).map(str::to_string));
    }
    let mut seen = HashSet::new();
    specs.retain(|s| seen.insert(s.clone()));
    prefetch(root, specs);
}

/// Runs `bundleDependency(input)`: in the project's bundler process (retried once, it may have just
/// exited after being idle), else in a one-off process (browser requests only — background prefetches
/// must never spawn one-off Bun processes if the bundler process is unavailable). `Ok` holds the
/// bundler's errors, if any; `Err` means no JavaScript runtime could run it.
async fn bundle(root: &Path, input: &serde_json::Value, request: Request) -> Result<String, String> {
    // `COM_DEPS_PROCESS=0`: a one-off process per package, as before the bundler process
    let attempts = if matches!(std::env::var("COM_DEPS_PROCESS").as_deref(), Ok("0") | Ok("false")) { 0 } else { 2 };
    let mut last_unavailable = None;
    for _ in 0..attempts {
        match crate::deps_process::bundle(root, input).await {
            Ok(()) => return Ok(String::new()),
            Err(crate::deps_process::BundleError::Failed(message)) => return Ok(message),
            Err(crate::deps_process::BundleError::Unavailable(reason)) => last_unavailable = Some(reason),
        }
    }
    if request == Request::Prefetch && attempts > 0 {
        return Err(last_unavailable.unwrap_or_else(|| "bundler process unavailable".to_string()));
    }
    let script = format!(
        "import {{ bundleDependency }} from {};\nawait bundleDependency({});\n",
        serde_json::to_string(&crate::rpc::clean_path(root.join(".nata/deps_bundler.ts"))).unwrap_or_default(),
        input
    );
    crate::worker_pool::spawn_once(root, &script).await.map(|output| output.stderr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_specs_reads_the_bundle_s_dependency_urls() {
        let code = "import React from \"/_nata/deps/react\";\nimport { a } from '/_nata/deps/@scope/pkg/sub.js';\nconst m = import(\"/_nata/deps/lazy-thing\");\nimport x from \"/_nata/deps/react\";\n\"/_nata/deps/../bad\"";
        assert_eq!(imported_specs(code), vec!["react", "@scope/pkg/sub", "lazy-thing"]);
    }

    #[test]
    fn install_output_names_the_packages_npm_refused() {
        let output = plain_output("\u{1b}[?25l\r  \u{1b}[38;2;56;189;248m⠋\u{1b}[0m Adding x... (0.1s)\u{1b}[K\r✖ bun add --lockfile-only x failed:\nerror: GET https://registry.npmjs.org/@zzq%2fnope - 404\n\nerror: GET https://registry.npmjs.org/no-such-thing - 404  0.15s\nerror: No version matching \"^99.0.0\" found for specifier \"clsx\" (but package exists)");
        assert!(!output.contains('⠋') && !output.contains('\u{1b}'), "{output}");
        assert_eq!(
            install_problems(&output),
            vec![
                InstallProblem::NotFound("@zzq/nope".into()),
                InstallProblem::NotFound("no-such-thing".into()),
                InstallProblem::NoVersion("clsx".into(), "^99.0.0".into()),
            ]
        );
        assert!(install_problems("error: ConnectionRefused downloading package manifest clsx").is_empty());
    }

    #[test]
    fn a_declared_package_is_installed_not_added() {
        let manifest = serde_json::json!({ "dependencies": { "react": "19.3.0", "clsx": "^2.1.0" } });
        assert!(declared(&manifest, "react") && declared(&manifest, "clsx") && declared(&manifest, "react@19.3.0"));
        assert!(!declared(&manifest, "react@19.3.1") && !declared(&manifest, "react-dom"));
        assert_eq!(split_version("@scope/pkg@1.2.3"), ("@scope/pkg", Some("1.2.3")));
        assert_eq!(split_version("@scope/pkg"), ("@scope/pkg", None));
    }

    #[test]
    fn an_edit_made_during_an_install_is_not_taken_for_its_own() {
        let deps = |list: &[(&str, &str)]| serde_json::json!({ "dependencies": list.iter().map(|(k, v)| (k.to_string(), (*v).into())).collect::<serde_json::Map<_, _>>() });
        let (known, clsx) = (deps(&[("react", "19.3.0")]), [("clsx".to_string(), "2.1.0".to_string())]);
        let added = deps(&[("clsx", "^2.1.0"), ("react", "19.3.0")]);
        // The install wrote the entry, the first of the file too, or found it there
        assert!(only_added(&known, &known, &added, &clsx));
        assert!(only_added(&serde_json::json!({}), &serde_json::json!({}), &deps(&[("clsx", "^2.1.0")]), &clsx));
        assert!(only_added(&known, &added, &added, &clsx));
        // Another package, another version of one, or of the package being installed
        assert!(!only_added(&known, &known, &deps(&[("clsx", "^2.1.0"), ("daisyui", "5"), ("react", "19.3.0")]), &clsx));
        assert!(!only_added(&known, &known, &deps(&[("clsx", "^2.1.0"), ("react", "19.2.0")]), &clsx));
        assert!(!only_added(&known, &added, &deps(&[("clsx", "2.0.0"), ("react", "19.3.0")]), &clsx));
        assert!(!only_added(&known, &known, &deps(&[("clsx", "2.0.0"), ("react", "19.3.0")]), &clsx));
        // It failed: a correction of its version is still to install
        assert!(!only_added(&known, &added, &added, &[]));
    }

    #[test]
    fn import_line_finds_the_statement() {
        let source = "\"use client\";\nimport { x } from './khong-co';\nimport y from \"pkg/sub\";\n";
        assert_eq!(import_line(source, "./khong-co"), Some(2));
        assert_eq!(import_line(source, "pkg"), Some(3));
        assert_eq!(import_line(source, "other"), None);
    }

    #[test]
    fn splits_scoped_and_plain_specifiers() {
        assert_eq!(split_specifier("react"), ("react".into(), "".into()));
        assert_eq!(split_specifier("react-dom/client"), ("react-dom".into(), "client".into()));
        assert_eq!(split_specifier("@hookform/resolvers/zod"), ("@hookform/resolvers".into(), "zod".into()));
        assert_eq!(split_specifier("@tanstack/react-query"), ("@tanstack/react-query".into(), "".into()));
    }

    #[test]
    fn rejects_paths_that_are_not_package_specifiers() {
        assert!(is_valid_specifier("react/jsx-runtime"));
        assert!(is_valid_specifier("@scope/pkg/sub"));
        assert!(!is_valid_specifier("../etc/passwd"));
        assert!(!is_valid_specifier("react/../../x"));
        assert!(!is_valid_specifier("a/b c"));
        assert!(!is_valid_specifier(""));
    }

    #[test]
    fn etag_changes_with_bundle_content() {
        assert_eq!(content_etag("export default 1"), content_etag("export default 1"));
        assert_ne!(content_etag("export default 1"), content_etag("export default 2"));
    }

    #[test]
    fn shared_cache_is_per_machine_and_versioned_like_the_project_cache() {
        let file = shared_cache_path("@hookform/resolvers/zod", "3.9.0");
        let home = crate::framework_react::com_home();
        assert_eq!(file, home.join("cache/deps").join(BUNDLE_FORMAT).join("@hookform__resolvers@3.9.0/zod.js"));
    }

    #[test]
    fn cache_path_is_versioned_per_subpath() {
        let root = Path::new("/p");
        assert_eq!(cache_path(root, "react", "19.1.0"), Path::new("/p/.nata/deps/v12/react@19.1.0/index.js"));
        assert_eq!(
            cache_path(root, "@hookform/resolvers/zod", "3.9.0"),
            Path::new("/p/.nata/deps/v12/@hookform__resolvers@3.9.0/zod.js")
        );
    }
}
