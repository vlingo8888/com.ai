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
//! - If the package cannot be installed (offline, unknown name) the request falls back to esm.sh.

use axum::body::Bytes;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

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
const BUNDLE_FORMAT: &str = "v11";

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

fn install_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn failed_installs() -> &'static Mutex<HashSet<String>> {
    static FAILED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FAILED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Installs `name` with `bun add` unless it is already present; returns the installed version.
/// Concurrent requests for the same package wait for a single install; a failed install is not
/// retried during this process (the esm.sh fallback is used instead).
pub async fn ensure_installed(root: &Path, name: &str) -> Option<String> {
    install(root, name, true).await
}

/// `ensure_installed` for a module the worker is waiting on (module_server.rs): the worker is not
/// restarted, since it is in the middle of loading that module and has cached no failure yet
pub async fn ensure_installed_for_worker(root: &Path, name: &str) -> Option<String> {
    install(root, name, false).await
}

async fn install(root: &Path, name: &str, restart_worker: bool) -> Option<String> {
    if let Some(version) = installed_version(root, name) {
        return Some(version);
    }
    if failed_installs().lock().map(|f| f.contains(name)).unwrap_or(false) {
        return None;
    }
    let lock = install_locks().lock().unwrap_or_else(|e| e.into_inner()).entry(name.to_string()).or_default().clone();
    let _guard = lock.lock().await;
    if let Some(version) = installed_version(root, name) {
        return Some(version);
    }

    crate::term::event(&format!("Installing {name}..."));
    let started = std::time::Instant::now();
    let Some(mut cmd) = add_command(root, &[name], false) else {
        crate::term::warn(&format!("Could not install {name} into the shared store (run `com pkg add {name}`), loading it from esm.sh instead"));
        if let Ok(mut failed) = failed_installs().lock() {
            failed.insert(name.to_string());
        }
        return None;
    };
    cmd.current_dir(root).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
    crate::worker_pool::apply_runner_env(&mut cmd, root);
    let result = cmd.output().await;

    match (result, installed_version(root, name)) {
        (Ok(out), Some(version)) if out.status.success() => {
            crate::term::success(&format!(
                "Installed {name}@{version} in {}",
                crate::term::format_ms(started.elapsed().as_secs_f64() * 1000.0)
            ));
            // The resolvers (and the worker) may have cached a failed resolution of this package
            crate::resolver::oxc::invalidate(root);
            if restart_worker {
                crate::worker_pool::restart(root).await;
            }
            Some(version)
        }
        (result, _) => {
            let detail = match result {
                Ok(out) => String::from_utf8_lossy(&out.stderr).trim().to_string(),
                Err(e) => e.to_string(),
            };
            crate::term::warn(&format!("Could not install {name}, loading it from esm.sh instead: {detail}"));
            if let Ok(mut failed) = failed_installs().lock() {
                failed.insert(name.to_string());
            }
            None
        }
    }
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

/// Installs `name@version` unless exactly that version is present (packages that must match another
/// package's version, like `react-server-dom-webpack` and `react`)
pub async fn ensure_version(root: &Path, name: &str, version: &str) -> bool {
    if installed_version(root, name).as_deref() == Some(version) {
        return true;
    }
    let key = format!("{name}@{version}");
    if failed_installs().lock().map(|f| f.contains(&key)).unwrap_or(false) {
        return false;
    }
    let lock = install_locks().lock().unwrap_or_else(|e| e.into_inner()).entry(key.clone()).or_default().clone();
    let _guard = lock.lock().await;
    if installed_version(root, name).as_deref() == Some(version) {
        return true;
    }
    crate::term::event(&format!("Installing {key}..."));
    let started = std::time::Instant::now();
    let Some(mut cmd) = add_command(root, &[&key], false) else { return false };
    cmd.current_dir(root).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
    crate::worker_pool::apply_runner_env(&mut cmd, root);
    let ok = matches!(cmd.output().await, Ok(out) if out.status.success()) && installed_version(root, name).as_deref() == Some(version);
    if ok {
        crate::term::success(&format!("Installed {key} in {}", crate::term::format_ms(started.elapsed().as_secs_f64() * 1000.0)));
        crate::worker_pool::restart(root).await;
    } else {
        crate::term::warn(&format!("Could not install {key}"));
        if let Ok(mut failed) = failed_installs().lock() {
            failed.insert(key);
        }
    }
    ok
}

/// Installs build-time packages (e.g. Tailwind) as devDependencies, all in one `bun add -d`.
/// Attempted at most once per process; returns whether all of them are installed afterwards.
pub async fn ensure_dev_packages(root: &Path, names: &[&str]) -> bool {
    let missing: Vec<&str> = names.iter().copied().filter(|n| installed_version(root, n).is_none()).collect();
    if missing.is_empty() {
        return true;
    }
    let key = missing.join(" ");
    if failed_installs().lock().map(|f| f.contains(&key)).unwrap_or(false) {
        return false;
    }
    let lock = install_locks().lock().unwrap_or_else(|e| e.into_inner()).entry(key.clone()).or_default().clone();
    let _guard = lock.lock().await;
    if names.iter().all(|n| installed_version(root, n).is_some()) {
        return true;
    }

    crate::term::event(&format!("Installing {}...", missing.join(", ")));
    let started = std::time::Instant::now();
    let Some(mut cmd) = add_command(root, &missing, true) else { return false };
    cmd.current_dir(root).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
    crate::worker_pool::apply_runner_env(&mut cmd, root);
    let ok = matches!(cmd.output().await, Ok(out) if out.status.success()) && names.iter().all(|n| installed_version(root, n).is_some());
    if ok {
        crate::term::success(&format!("Installed {} in {}", missing.join(", "), crate::term::format_ms(started.elapsed().as_secs_f64() * 1000.0)));
        crate::worker_pool::restart(root).await;
    } else if let Ok(mut failed) = failed_installs().lock() {
        failed.insert(key);
    }
    ok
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
        return DepResult::Fallback(esm_sh_url(spec));
    };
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
    let errors = match bundle(root, &input, request).await {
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
        assert_eq!(cache_path(root, "react", "19.1.0"), Path::new("/p/.nata/deps/v11/react@19.1.0/index.js"));
        assert_eq!(
            cache_path(root, "@hookform/resolvers/zod", "3.9.0"),
            Path::new("/p/.nata/deps/v11/@hookform__resolvers@3.9.0/zod.js")
        );
    }
}
