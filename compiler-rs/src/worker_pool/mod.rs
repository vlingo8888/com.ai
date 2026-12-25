//! Persistent Bun worker per project, replacing one `bun -e <runner>` process per SSR render,
//! Server Action and route handler.
//!
//! Transport is binary frames over the worker's stdin/stdout (see `worker.ts` for the layout), so
//! request/response bodies travel as raw bytes and many requests are in flight on one process at once;
//! the worker isolates their state with AsyncLocalStorage.
//!
//! Lifecycle:
//! - started in the background when the dev server boots (`prewarm`), or on the first request;
//! - server code changes do not restart it: modules are loaded through the engine (`Bun.plugin` asks
//!   for `rsc:` / `ssr:` modules with a `CALL` frame, see `module_server.rs`), and the module graph
//!   gives changed files new versioned specifiers. `restart` remains for environment/config changes,
//!   and recycles the process after many invalidations so stale module versions do not pile up;
//! - stopped after `COM_WORKER_IDLE` seconds without requests (default 600, `0` = never), and started
//!   again on demand, so an idle `com dev` costs no worker memory.
//!
//! `COM_WORKER=0` disables the pool; callers then run their runner scripts in one-off processes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use crate::platform::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Semaphore};

const WORKER_SOURCE: &str = include_str!("worker.ts");
const EXPLAIN_ERROR: &str = include_str!("explain_error.ts");
const SERIAL_IMPORT: &str = include_str!("serial_import.ts");
const SSR_RUNTIME: &str = include_str!("../ssr/runtime.ts");
const ROUTE_RUNTIME: &str = include_str!("../route_handler/runtime.ts");
const RPC_RUNTIME: &str = include_str!("../rpc_runtime.ts");
const DEPS_BUNDLER: &str = include_str!("../deps_bundler.ts");
const METADATA_RUNTIME: &str = include_str!("../ssr/metadata_runtime.ts");
const RSC_RUNTIME: &str = include_str!("../rsc/rsc_runtime.ts");
const RSC_SSR: &str = include_str!("../rsc/ssr_runtime.ts");
const RSC_RENDER: &str = include_str!("../rsc/render.ts");
pub const RSC_BOUNDARIES: &str = include_str!("../rsc/boundaries.js");

const KIND_REQUEST: u8 = 1;
const KIND_RESULT: u8 = 2;
/// Part of a streamed response (worker -> engine), before its `RESULT`
const KIND_CHUNK: u8 = 3;
const KIND_READY: u8 = 4;
const KIND_SHUTDOWN: u8 = 5;
/// A request from the worker to the engine (load a module), answered with `REPLY`
const KIND_CALL: u8 = 6;
const KIND_REPLY: u8 = 7;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_GRACE: Duration = Duration::from_millis(800);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
/// …and up to this while a package installs: a page may be loading a module that waits for it
const DRAIN_INSTALL_TIMEOUT: Duration = Duration::from_secs(90);
/// How long a worker may take to answer a ping. Its event loop answers, whatever waits on the network or
/// the database; only code that never gives it back does not
const PING_TIMEOUT: Duration = Duration::from_secs(2);
/// …and before it is killed for not answering: reading a big file or a heavy query keeps it busy for
/// seconds, and killing it fails every request it has
const STUCK_TIMEOUT: Duration = Duration::from_secs(10);
/// A request must have run this long before an edit replaces a worker that does not answer
const STUCK_AFTER: Duration = Duration::from_secs(10);

/// Result of one worker command
#[derive(Debug, Clone)]
pub struct Reply {
    /// `{"ok", "output", "code", "logs": {"stdout", "stderr"}, "error"?}` (see `worker.ts`)
    pub meta: serde_json::Value,
    /// Raw response body (route handlers), empty otherwise
    pub body: Vec<u8>,
}

impl Reply {
    pub fn output(&self) -> &serde_json::Value {
        &self.meta["output"]
    }
    pub fn code(&self) -> i64 {
        self.meta["code"].as_i64().unwrap_or(1)
    }
    pub fn stdout(&self) -> &str {
        self.meta["logs"]["stdout"].as_str().unwrap_or("")
    }
    pub fn stderr(&self) -> &str {
        self.meta["logs"]["stderr"].as_str().unwrap_or("")
    }
    /// Error raised by the worker itself (unknown command, runtime failed to import)
    pub fn error(&self) -> Option<&str> {
        if self.meta["ok"].as_bool() == Some(false) {
            Some(self.meta["error"].as_str().unwrap_or("worker command failed"))
        } else {
            None
        }
    }
}

/// Output of a runner script, shaped like `std::process::Output`
#[derive(Debug, Clone)]
pub struct ScriptOutput {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

/// `Unavailable` means "use a one-off process instead"; `Failed` means the worker took the request
/// but died or timed out
#[derive(Debug)]
pub enum WorkerError {
    Unavailable(String),
    Failed(String),
}

impl std::fmt::Display for WorkerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkerError::Unavailable(e) | WorkerError::Failed(e) => f.write_str(e),
        }
    }
}

/// One event of a streamed command: body chunks (the first may carry response head metadata), then
/// the final result
#[derive(Debug)]
pub enum StreamEvent {
    Chunk { meta: serde_json::Value, body: Vec<u8> },
    End(Reply),
}

enum PendingEntry {
    Once(oneshot::Sender<Reply>),
    Stream(tokio::sync::mpsc::UnboundedSender<StreamEvent>),
}

type Pending = Mutex<HashMap<u32, PendingEntry>>;

/// A request the worker has not answered yet
struct Running {
    /// For the log: `modules/notes/service.ts → listNotes`, `/about`
    label: String,
    since: Instant,
}

struct Handle {
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    child: tokio::sync::Mutex<Child>,
    pending: Arc<Pending>,
    running: Mutex<HashMap<u32, Running>>,
    /// Why the engine killed it (`replace_stuck`), told to the requests it had, and the request at fault
    stuck: Mutex<Option<(String, Option<u32>)>>,
    /// `replace_if_stuck` watches it already
    watched: AtomicBool,
    alive: Arc<AtomicBool>,
    next_id: AtomicU32,
    inflight: AtomicUsize,
    last_used: Mutex<Instant>,
    limiter: Semaphore,
    /// Resident memory at the first idle check, once the app has loaded (React, the database)
    baseline_rss_mb: Mutex<Option<u64>>,
}

impl Handle {
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn exit_reason(&self) -> Option<String> {
        self.stuck.lock().unwrap_or_else(|e| e.into_inner()).clone().map(|(message, _)| message)
    }

    /// The requests it runs, the one that has waited longest first
    fn requests(&self) -> Vec<(u32, String, Duration)> {
        let running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<_> = running.iter().map(|(id, r)| (*id, r.label.clone(), r.since.elapsed())).collect();
        list.sort_by_key(|(id, _, waited)| (std::cmp::Reverse(*waited), *id));
        list
    }

    /// Whether the worker's event loop runs
    async fn answers(self: &Arc<Self>, within: Duration) -> bool {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, PendingEntry::Once(tx));
        let ping = async {
            // Also stuck here when the worker stopped reading and the pipe is full
            let frame = encode_frame(KIND_REQUEST, id, &serde_json::json!({ "cmd": "ping", "input": {} }), &[]);
            write_frame(&self.stdin, frame).await.is_ok() && rx.await.is_ok()
        };
        let answered = tokio::time::timeout(within, ping).await.unwrap_or(false);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        answered
    }

    /// Kills the worker if its event loop does not run any more (`while (true) {}` in a Server Action
    /// blocks every page); the next request starts another
    async fn replace_stuck(self: &Arc<Self>) -> bool {
        if !self.is_alive() || self.answers(STUCK_TIMEOUT).await || !self.is_alive() {
            return false;
        }
        let requests = self.requests();
        let id = requests.first().map(|(id, _, _)| *id);
        let message = stuck_message(requests.into_iter().map(|(_, label, _)| label).collect());
        crate::term::error("Server code never ends", Some(&message), None);
        *self.stuck.lock().unwrap_or_else(|e| e.into_inner()) = Some((message, id));
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.child.lock().await.start_kill();
        true
    }
}

/// What the user is told about a worker that does not answer. With several requests running, any of them
/// may be the one that never ends
fn stuck_message(mut labels: Vec<String>) -> String {
    let mut seen = std::collections::HashSet::new();
    labels.retain(|label| seen.insert(label.clone()));
    let what = match labels.as_slice() {
        [] => "Đoạn code trong app chạy mãi không dừng".to_string(),
        [one] => format!("Đoạn code trong {one} chạy mãi không dừng"),
        [first @ .., last] => format!("Có thể một trong những đoạn code này chạy mãi không dừng: {} hoặc {last}", first.join(", ")),
    };
    format!("{what}, nên cả app bị đứng. Hãy kiểm tra vòng lặp (while, for) hoặc hàm tự gọi lại chính nó.")
}

/// How a request is named to the user
fn request_label(root: &Path, cmd: &str, input: &serde_json::Value) -> String {
    let text = |key: &str| input[key].as_str().unwrap_or("").to_string();
    let relative = |path: &str| {
        let path = path.split('?').next().unwrap_or(path).trim_start_matches("rsc:");
        path.strip_prefix(&*format!("{}/", crate::rpc::clean_path(root))).unwrap_or(path).to_string()
    };
    match cmd {
        "rpc" => format!("{} → {}", text("clean"), text("action")),
        "action" => {
            let graph = crate::module_graph::for_root(root);
            let graph = graph.read().unwrap_or_else(|e| e.into_inner());
            match graph.action(&text("actionId")) {
                Some((file, export)) => format!("{} → {export}", relative(&crate::rpc::clean_path(file))),
                None => input["route"]["pathname"].as_str().unwrap_or("/").to_string(),
            }
        }
        "rsc" => format!("trang {}", input["route"]["pathname"].as_str().unwrap_or("/")),
        "route" => relative(&text("filePath")),
        other => other.to_string(),
    }
}

type Slot = Arc<tokio::sync::Mutex<Option<Arc<Handle>>>>;

fn slots() -> &'static Mutex<HashMap<PathBuf, Slot>> {
    static SLOTS: OnceLock<Mutex<HashMap<PathBuf, Slot>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn slot_for(root: &Path) -> Slot {
    let mut map = slots().lock().unwrap_or_else(|e| e.into_inner());
    map.entry(root.to_path_buf()).or_default().clone()
}

pub fn enabled() -> bool {
    !matches!(std::env::var("COM_WORKER").as_deref(), Ok("0") | Ok("false") | Ok("off"))
}

fn env_number(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(default)
}

/// A random key per server process (256 bits). `RandomState` is seeded from the OS random source;
/// a fresh hasher per round plus the process id and time are mixed through blake3
fn action_key() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        use std::hash::{BuildHasher, Hasher};
        let mut seed = blake3::Hasher::new();
        for round in 0u64..8 {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(round);
            seed.update(&h.finish().to_le_bytes());
        }
        seed.update(&std::process::id().to_le_bytes());
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        seed.update(&now.as_nanos().to_le_bytes());
        seed.finalize().to_hex().to_string()
    })
}

/// Same environment the per-request runners received: PATH with Bun locations, project `.env*` files
pub fn apply_runner_env(cmd: &mut Command, root: &Path) {
    // Packages from the shared store (store.rs)
    cmd.envs(crate::store::env(root));
    if let Ok(curr_path) = std::env::var("PATH") {
        let mut paths = vec![];
        if let Some(userprofile) = std::env::var_os("USERPROFILE") {
            paths.push(PathBuf::from(userprofile).join(".bun/bin").to_string_lossy().to_string());
        }
        if let Some(home) = std::env::var_os("HOME") {
            paths.push(PathBuf::from(home).join(".bun/bin").to_string_lossy().to_string());
        }
        #[cfg(unix)]
        {
            paths.push("/opt/homebrew/bin".to_string());
            paths.push("/usr/local/bin".to_string());
        }
        paths.push(curr_path);
        let sep = if cfg!(windows) { ";" } else { ":" };
        cmd.env("PATH", paths.join(sep));
    }

    // next.config `env` (once the config is loaded)
    if let Some(config) = crate::next_config::for_root(root) {
        for (k, v) in config["env"].as_object().into_iter().flatten() {
            if let Some(v) = v.as_str() {
                cmd.env(k, v);
            }
        }
    }
    // Next.js precedence; the process environment wins (inherited, so file values never override it)
    for (k, v) in crate::env::load_files(root) {
        if std::env::var_os(&k).is_none() {
            cmd.env(k, v);
        }
    }

    // Seals the values inline Server Actions close over (rsc/render.ts); every worker of this server
    // shares it. NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, when set, takes precedence (several servers)
    cmd.env("NATA_ACTION_KEY", action_key());

    cmd.env("NODE_ENV", crate::mode::node_env());
    // Set by Next.js for server code; instrumentation.ts `register()` usually checks it
    cmd.env("NEXT_RUNTIME", "nodejs");
    if !crate::mode::is_production() {
        // The dev server renders SQL (including errors) from the query log itself
        cmd.env("COM_DEV_QUERY_LOG", "1");
    }
}

/// `instrumentation.(ts|js)` at the project root or in `src/`
pub fn instrumentation_file(root: &Path) -> Option<PathBuf> {
    [root.to_path_buf(), root.join("src")]
        .iter()
        .flat_map(|dir| ["ts", "js", "mjs"].map(|ext| dir.join(format!("instrumentation.{ext}"))))
        .find(|p| p.is_file())
}

/// A runtime source built into the engine, or with `COM_RUNTIME_SRC=<repo>/compiler-rs/src` the file
/// itself (`rel` is its path under `src/`): editing a runtime then needs no Rust rebuild, only a
/// `com dev` restart (framework development)
pub fn runtime_source(rel: &str, embedded: &'static str) -> std::borrow::Cow<'static, str> {
    match std::env::var_os("COM_RUNTIME_SRC") {
        Some(dir) => std::fs::read_to_string(Path::new(&dir).join(rel)).map(Into::into).unwrap_or(embedded.into()),
        None => embedded.into(),
    }
}

/// Writes the worker and the runtimes it imports into `.nata/`. Called before each page request: after
/// the first call of the process only checks they are still there (the sources cannot change while
/// the engine runs, see `runtime_source`)
pub fn write_runtime_files(root: &Path) -> std::io::Result<PathBuf> {
    static WRITTEN: OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    let written = WRITTEN.get_or_init(Default::default);
    let nata_dir = root.join(".nata");
    // What these files import (`./next/request.ts`, `core`): restored first if it was deleted since startup
    crate::rpc::RpcExecutor::ensure_runtime_env(root);
    let known = written.lock().map(|set| set.contains(root)).unwrap_or(false);
    if known && RUNTIME_FILES.iter().all(|(name, _, _)| nata_dir.join(name).is_file()) {
        return Ok(nata_dir.join("worker.ts"));
    }
    std::fs::create_dir_all(&nata_dir)?;
    for (name, rel, embedded) in RUNTIME_FILES {
        let source = runtime_source(rel, embedded);
        let path = nata_dir.join(name);
        // Skip identical content so file watchers and Bun's cache see no change
        if std::fs::read_to_string(&path).ok().as_deref() != Some(&*source) {
            std::fs::write(&path, &*source)?;
        }
    }
    if let Ok(mut set) = written.lock() {
        set.insert(root.to_path_buf());
    }
    Ok(nata_dir.join("worker.ts"))
}

/// `.nata/` file name, path under `src/` (for `COM_RUNTIME_SRC`), embedded source
const RUNTIME_FILES: [(&str, &str, &str); 12] = [
        ("worker.ts", "worker_pool/worker.ts", WORKER_SOURCE),
        ("explain_error.ts", "worker_pool/explain_error.ts", EXPLAIN_ERROR),
        ("serial_import.ts", "worker_pool/serial_import.ts", SERIAL_IMPORT),
        ("ssr_runtime.ts", "ssr/runtime.ts", SSR_RUNTIME),
        ("route_handler_runtime.ts", "route_handler/runtime.ts", ROUTE_RUNTIME),
        ("rpc_runtime.ts", "rpc_runtime.ts", RPC_RUNTIME),
        ("deps_bundler.ts", "deps_bundler.ts", DEPS_BUNDLER),
        ("metadata_runtime.ts", "ssr/metadata_runtime.ts", METADATA_RUNTIME),
        ("rsc_runtime.ts", "rsc/rsc_runtime.ts", RSC_RUNTIME),
        ("rsc_ssr.ts", "rsc/ssr_runtime.ts", RSC_SSR),
        ("rsc_render.ts", "rsc/render.ts", RSC_RENDER),
        ("rsc_boundaries.js", "rsc/boundaries.js", RSC_BOUNDARIES),
];

// ---------- framing ----------

fn encode_frame(kind: u8, id: u32, meta: &serde_json::Value, body: &[u8]) -> Vec<u8> {
    let meta_bytes = serde_json::to_vec(meta).unwrap_or_else(|_| b"{}".to_vec());
    let length = 1 + 4 + 4 + meta_bytes.len() + body.len();
    let mut frame = Vec::with_capacity(4 + length);
    frame.extend_from_slice(&(length as u32).to_le_bytes());
    frame.push(kind);
    frame.extend_from_slice(&id.to_le_bytes());
    frame.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    frame.extend_from_slice(&meta_bytes);
    frame.extend_from_slice(body);
    frame
}

/// Writes a whole frame, in a task of its own: the caller is usually a page request, dropped as soon as
/// the browser goes away. Stopping there while the pipe is full (the worker is busy) would leave half a
/// frame behind, and the worker would read the next frames as the rest of it.
async fn write_frame(stdin: &Arc<tokio::sync::Mutex<ChildStdin>>, frame: Vec<u8>) -> std::io::Result<()> {
    let stdin = stdin.clone();
    let write = tokio::spawn(async move {
        let mut stdin = stdin.lock().await;
        stdin.write_all(&frame).await?;
        stdin.flush().await
    });
    write.await.unwrap_or_else(|e| Err(std::io::Error::other(e)))
}

async fn read_frame(stdout: &mut ChildStdout) -> std::io::Result<(u8, u32, serde_json::Value, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    stdout.read_exact(&mut len_buf).await?;
    let length = u32::from_le_bytes(len_buf) as usize;
    let mut buf = vec![0u8; length];
    stdout.read_exact(&mut buf).await?;
    if length < 9 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "short frame"));
    }
    let kind = buf[0];
    let id = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    let meta_len = u32::from_le_bytes([buf[5], buf[6], buf[7], buf[8]]) as usize;
    let meta_end = (9 + meta_len).min(length);
    let meta = serde_json::from_slice(&buf[9..meta_end]).unwrap_or(serde_json::Value::Null);
    let body = buf[meta_end..].to_vec();
    Ok((kind, id, meta, body))
}

// ---------- process management ----------

async fn spawn(root: &Path) -> Result<Arc<Handle>, String> {
    let script_path = write_runtime_files(root).map_err(|e| format!("could not write worker: {e}"))?;
    // A new process has an empty module registry: server modules start again from version 0 state
    crate::module_graph::for_root(root).write().unwrap_or_else(|e| e.into_inner()).reset_server_layers();

    let mut cmd = crate::rpc::bun_command();
    cmd.args(crate::store::bun_args(root));
    // --smol: a more aggressive GC and smaller heap; dev traffic is light, memory matters more
    if !matches!(std::env::var("COM_WORKER_SMOL").as_deref(), Ok("0") | Ok("false")) {
        cmd.arg("--smol");
    }
    cmd.arg(&script_path)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    apply_runner_env(&mut cmd, root);

    let mut child = cmd.spawn().map_err(|e| format!("could not spawn bun: {e}"))?;
    let stdin = child.stdin.take().ok_or("worker stdin unavailable")?;
    let mut stdout = child.stdout.take().ok_or("worker stdout unavailable")?;

    // Wait for the ready frame so startup failures surface here, not as a request timeout
    match tokio::time::timeout(STARTUP_TIMEOUT, read_frame(&mut stdout)).await {
        Ok(Ok((KIND_READY, _, _, _))) => {}
        Ok(Ok(_)) => return Err("worker sent an unexpected first frame".to_string()),
        Ok(Err(e)) => return Err(format!("worker exited during startup: {e}")),
        Err(_) => return Err("worker did not start in time".to_string()),
    }

    let pending: Arc<Pending> = Arc::new(Mutex::new(HashMap::new()));
    let alive = Arc::new(AtomicBool::new(true));
    let stdin = Arc::new(tokio::sync::Mutex::new(stdin));
    {
        let pending = pending.clone();
        let alive = alive.clone();
        let stdin = stdin.clone();
        let root = root.to_path_buf();
        tokio::spawn(async move {
            loop {
                match read_frame(&mut stdout).await {
                    Ok((KIND_RESULT, id, meta, body)) => {
                        let entry = pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                        match entry {
                            Some(PendingEntry::Once(tx)) => {
                                let _ = tx.send(Reply { meta, body });
                            }
                            Some(PendingEntry::Stream(tx)) => {
                                let _ = tx.send(StreamEvent::End(Reply { meta, body }));
                            }
                            None => {}
                        }
                    }
                    Ok((KIND_CHUNK, id, meta, body)) => {
                        let map = pending.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(PendingEntry::Stream(tx)) = map.get(&id) {
                            let _ = tx.send(StreamEvent::Chunk { meta, body });
                        }
                    }
                    Ok((KIND_CALL, id, meta, body)) => {
                        let stdin = stdin.clone();
                        let root = root.clone();
                        tokio::spawn(async move {
                            let cmd = meta["cmd"].as_str().unwrap_or("").to_string();
                            let (reply_meta, reply_body) =
                                crate::module_server::handle_call(root, cmd, meta["input"].clone(), body).await;
                            let frame = encode_frame(KIND_REPLY, id, &reply_meta, &reply_body);
                            let _ = write_frame(&stdin, frame).await;
                        });
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            // Process gone: dropping the senders fails every waiting request
            alive.store(false, Ordering::SeqCst);
            pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });
    }

    // instrumentation.ts: `register()` finishes before the worker takes requests
    if let Some(file) = instrumentation_file(root) {
        if let Some(specifier) = crate::module_graph::server_module_specifier(root, &file) {
            // What it imports compiles with the config (serverExternalPackages): load that first
            if crate::next_config::for_root(root).is_none() {
                if let Some(input) = crate::next_config::load_input(root) {
                    if let Some(reply) = startup_request(&stdin, &pending, u32::MAX - 1, "next_config", input).await {
                        crate::next_config::store(root, &reply);
                    }
                }
            }
            match startup_request(&stdin, &pending, u32::MAX, "instrumentation", serde_json::json!({ "specifier": specifier })).await {
                Some(reply) => {
                    crate::ssr::worker::print_logs(reply.stdout(), reply.stderr());
                    if let Some(err) = reply.error() {
                        crate::term::error("instrumentation.ts register() failed", Some(err), None);
                    }
                }
                None => crate::term::warn("instrumentation.ts register() did not finish in time"),
            }
        }
    }

    let concurrency = env_number("COM_WORKER_CONCURRENCY", 32).max(1) as usize;
    ensure_idle_reaper();
    Ok(Arc::new(Handle {
        stdin,
        child: tokio::sync::Mutex::new(child),
        pending,
        running: Mutex::new(HashMap::new()),
        stuck: Mutex::new(None),
        watched: AtomicBool::new(false),
        alive,
        next_id: AtomicU32::new(1),
        inflight: AtomicUsize::new(0),
        last_used: Mutex::new(Instant::now()),
        limiter: Semaphore::new(concurrency),
        baseline_rss_mb: Mutex::new(None),
    }))
}

/// A request sent while the worker starts, before it takes other requests (ids above the counter's)
async fn startup_request(
    stdin: &Arc<tokio::sync::Mutex<ChildStdin>>,
    pending: &Pending,
    id: u32,
    cmd: &str,
    input: serde_json::Value,
) -> Option<Reply> {
    let (tx, rx) = oneshot::channel();
    pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, PendingEntry::Once(tx));
    let frame = encode_frame(KIND_REQUEST, id, &serde_json::json!({ "cmd": cmd, "input": input }), &[]);
    let _ = write_frame(stdin, frame).await;
    tokio::time::timeout(STARTUP_TIMEOUT, rx).await.ok()?.ok()
}

/// Stops every worker after its requests in flight (`com start` shutting down)
pub async fn shutdown_all() {
    let all: Vec<Slot> = slots().lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
    for slot in all {
        if let Some(handle) = slot.lock().await.take() {
            shutdown(handle).await;
        }
    }
}

async fn shutdown(handle: Arc<Handle>) {
    let started = Instant::now();
    let patience = || if crate::deps::install_running() { DRAIN_INSTALL_TIMEOUT } else { DRAIN_TIMEOUT };
    while handle.is_alive() && handle.inflight.load(Ordering::SeqCst) > 0 && started.elapsed() < patience() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Bounded: the pipe of a worker that stopped reading may be full
    let bye = write_frame(&handle.stdin, encode_frame(KIND_SHUTDOWN, 0, &serde_json::json!({}), &[]));
    let _ = tokio::time::timeout(SHUTDOWN_GRACE, bye).await;
    let mut child = handle.child.lock().await;
    // Graceful exit lets PGlite flush; kill only if it hangs
    if tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
}

/// Decrements the in-flight counter however the request ends
struct InflightGuard(Arc<Handle>, Option<u32>);

impl InflightGuard {
    /// Lists the request among those the worker runs, until it ends
    fn running(&mut self, id: u32, root: &Path, cmd: &str, input: &serde_json::Value) {
        self.1 = Some(id);
        let request = Running { label: request_label(root, cmd, input), since: Instant::now() };
        self.0.running.lock().unwrap_or_else(|e| e.into_inner()).insert(id, request);
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Some(id) = self.1 {
            self.0.running.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        }
        self.0.inflight.fetch_sub(1, Ordering::SeqCst);
        *self.0.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }
}

async fn acquire(root: &Path) -> Result<InflightGuard, WorkerError> {
    let slot = slot_for(root);
    let mut guard = slot.lock().await;
    let needs_spawn = guard.as_ref().map_or(true, |h| !h.is_alive());
    if needs_spawn {
        let crashed = guard.is_some();
        let handle = spawn(root).await.map_err(WorkerError::Unavailable)?;
        *guard = Some(handle);
        if crashed {
            crate::term::warn("Worker restarted");
        }
    }
    let handle = guard.as_ref().expect("worker started above").clone();
    // Counted while the slot is still locked, so a concurrent restart drains this request
    handle.inflight.fetch_add(1, Ordering::SeqCst);
    Ok(InflightGuard(handle, None))
}

/// Runs a worker command (`ssr`, `route`, `rpc`, `eval`), starting the worker if needed
pub async fn call(root: &Path, cmd: &str, input: serde_json::Value, body: Vec<u8>) -> Result<Reply, WorkerError> {
    if !enabled() {
        return Err(WorkerError::Unavailable("disabled by COM_WORKER=0".to_string()));
    }
    let mut guard = acquire(root).await?;
    let handle = guard.0.clone();
    let _permit = handle.limiter.acquire().await.map_err(|e| WorkerError::Failed(e.to_string()))?;

    let id = handle.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    handle.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, PendingEntry::Once(tx));
    guard.running(id, root, cmd, &input);
    let answer = async {
        send_request(&handle, id, cmd, input, &body).await?;
        rx.await.map_err(|_| {
            WorkerError::Failed(handle.exit_reason().unwrap_or_else(|| "worker exited while handling the request".to_string()))
        })
    };

    match tokio::time::timeout(request_timeout(), answer).await {
        Ok(result) => result,
        Err(_) => {
            handle.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            handle.replace_stuck().await;
            Err(WorkerError::Failed(handle.exit_reason().unwrap_or_else(|| format!("request timed out after {}s", request_timeout().as_secs()))))
        }
    }
}

/// `REQUEST_TIMEOUT`, or `COM_WORKER_TIMEOUT` seconds
fn request_timeout() -> Duration {
    Duration::from_secs(env_number("COM_WORKER_TIMEOUT", REQUEST_TIMEOUT.as_secs()).max(1))
}

/// A streamed request has no time limit (a page may wait for an AI answer): as long as it has not ended,
/// checks that the worker still runs
fn watch_stream(handle: Arc<Handle>, id: u32) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(request_timeout()).await;
            let waiting = handle.running.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&id);
            if !waiting || !handle.is_alive() || handle.replace_stuck().await {
                return;
            }
        }
    });
}

/// After an edit: when the worker is stuck in code that never ends, replaces it now instead of after
/// `REQUEST_TIMEOUT`, so the corrected code runs. In the background; a worker without requests is left alone.
pub fn replace_if_stuck(root: &Path) {
    let slot = slot_for(root);
    tokio::spawn(async move {
        // Taken while a worker starts or drains: then there is nothing to replace
        let Some(handle) = slot.try_lock().ok().and_then(|guard| guard.clone()) else { return };
        if handle.watched.swap(true, Ordering::SeqCst) {
            return;
        }
        while let Some((_, _, waited)) = handle.requests().into_iter().next().filter(|_| handle.is_alive()) {
            if waited >= STUCK_AFTER {
                handle.replace_stuck().await;
                break;
            }
            if handle.answers(PING_TIMEOUT).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        handle.watched.store(false, Ordering::SeqCst);
    });
}

async fn send_request(handle: &Arc<Handle>, id: u32, cmd: &str, input: serde_json::Value, body: &[u8]) -> Result<(), WorkerError> {
    let frame = encode_frame(KIND_REQUEST, id, &serde_json::json!({ "cmd": cmd, "input": input }), body);
    if let Err(e) = write_frame(&handle.stdin, frame).await {
        handle.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        handle.alive.store(false, Ordering::SeqCst);
        return Err(WorkerError::Failed(format!("worker write failed: {e}")));
    }
    Ok(())
}

/// A streamed worker command: the receiver yields body chunks as the worker produces them, then the
/// final `Reply`. The worker stays counted as busy (so a restart drains it) until the stream ends.
pub struct WorkerStream {
    pub events: tokio::sync::mpsc::UnboundedReceiver<StreamEvent>,
    guard: InflightGuard,
}

impl WorkerStream {
    /// The worker was killed because of another request, before or while it ran this one
    pub fn blocked_by_another(&self) -> bool {
        let stuck = self.guard.0.stuck.lock().unwrap_or_else(|e| e.into_inner());
        stuck.as_ref().is_some_and(|(_, id)| id.is_some() && *id != self.guard.1)
    }

    /// Why the stream stopped without its `End`
    pub fn exit_reason(&self) -> String {
        self.guard.0.exit_reason().unwrap_or_else(|| "The server worker exited while rendering".to_string())
    }
}

/// Runs a command whose output is streamed (`rsc`): see `WorkerStream`
pub async fn call_stream(root: &Path, cmd: &str, input: serde_json::Value, body: Vec<u8>) -> Result<WorkerStream, WorkerError> {
    if !enabled() {
        return Err(WorkerError::Unavailable("disabled by COM_WORKER=0".to_string()));
    }
    let mut guard = acquire(root).await?;
    let handle = guard.0.clone();
    let id = handle.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    handle.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, PendingEntry::Stream(tx));
    guard.running(id, root, cmd, &input);
    watch_stream(handle.clone(), id);
    send_request(&handle, id, cmd, input, &body).await?;
    Ok(WorkerStream { events: rx, guard })
}

/// Restarts the project's worker so changed modules are re-imported; running requests finish first
pub async fn restart(root: &Path) {
    if !enabled() {
        return;
    }
    let slot = slot_for(root);
    let mut guard = slot.lock().await;
    if let Some(old) = guard.take() {
        shutdown(old).await;
    }
    match spawn(root).await {
        Ok(handle) => *guard = Some(handle),
        Err(e) => crate::term::warn(&format!("Could not restart worker: {e}")),
    }
}

/// Starts the worker in the background so the first request does not pay the startup cost
pub fn prewarm(root: &Path) {
    if !enabled() {
        return;
    }
    let root = root.to_path_buf();
    tokio::spawn(async move {
        let slot = slot_for(&root);
        let mut guard = slot.lock().await;
        if guard.is_none() {
            match spawn(&root).await {
                Ok(handle) => *guard = Some(handle),
                Err(e) => crate::term::warn(&format!("Worker unavailable, falling back to per-request processes: {e}")),
            }
        }
    });
}

/// How long a worker is idle before its memory is checked against `COM_WORKER_MAX_RSS_MB`
const RECYCLE_CHECK_AFTER: Duration = Duration::from_secs(30);
const REAPER_TICK: Duration = Duration::from_secs(15);

/// Stops workers that have been idle longer than `COM_WORKER_IDLE` seconds, and replaces a worker
/// whose memory grew too much once it is idle: the JavaScript heap of a dev worker stays small, but
/// native memory (JIT code, the allocator, leaks in application code, module versions left by edits)
/// only grows. The next request starts a fresh one.
///
/// "Too much" is measured from what the worker used at its first idle check: an app with an embedded
/// database starts well above a fixed limit, and replacing its worker after every pause only made each
/// next request a cold start. `COM_WORKER_MAX_GROWTH_MB` (default 150, `0` = never) is the growth
/// allowed; `COM_WORKER_MAX_RSS_MB` sets a fixed limit instead (`0` = never).
fn ensure_idle_reaper() {
    static STARTED: OnceLock<()> = OnceLock::new();
    let idle_secs = env_number("COM_WORKER_IDLE", 600);
    let fixed_limit = std::env::var("COM_WORKER_MAX_RSS_MB").ok().and_then(|v| v.trim().parse::<u64>().ok());
    let growth_mb = env_number("COM_WORKER_MAX_GROWTH_MB", 150);
    let recycle = fixed_limit.map_or(growth_mb > 0, |mb| mb > 0);
    if (idle_secs == 0 && !recycle) || STARTED.set(()).is_err() {
        return;
    }
    let idle = if idle_secs == 0 { Duration::MAX } else { Duration::from_secs(idle_secs) };
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(REAPER_TICK.min(idle)).await;
            // instrumentation.ts `register()` may start servers that live as long as the app (the RPC
            // backend of comx builds): such workers stay up
            let all: Vec<Slot> = slots()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|(root, _)| instrumentation_file(root).is_none())
                .map(|(_, slot)| slot.clone())
                .collect();
            for slot in all {
                let Ok(mut guard) = slot.try_lock() else { continue };
                let Some(handle) = guard.as_ref() else { continue };
                let idle_for = handle.last_used.lock().map(|t| t.elapsed()).unwrap_or_default();
                let quiet = handle.inflight.load(Ordering::SeqCst) == 0;
                let expired = quiet && idle_for >= idle;
                // One check per idle stretch: the first tick after RECYCLE_CHECK_AFTER
                let oversized = quiet
                    && !expired
                    && recycle
                    && idle_for >= RECYCLE_CHECK_AFTER
                    && idle_for < RECYCLE_CHECK_AFTER + REAPER_TICK
                    && match handle.child.lock().await.id() {
                        Some(pid) => rss_mb(pid).await.is_some_and(|rss| {
                            let baseline = *handle.baseline_rss_mb.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(rss);
                            let limit = recycle_limit(fixed_limit, growth_mb, baseline);
                            let over = rss > limit;
                            if over {
                                let why = match fixed_limit {
                                    Some(mb) => format!("limit {mb}MB: COM_WORKER_MAX_RSS_MB"),
                                    None => format!("started at {baseline}MB, growth allowed {growth_mb}MB: COM_WORKER_MAX_GROWTH_MB"),
                                };
                                crate::term::event(&format!("Restarting the server worker to free memory ({rss}MB, {why})"));
                            }
                            over
                        }),
                        None => false,
                    };
                if expired || oversized {
                    if let Some(handle) = guard.take() {
                        shutdown(handle).await;
                    }
                }
            }
        }
    });
}

/// Memory above which an idle worker is replaced: the fixed limit when set, else its first measured
/// memory plus the allowed growth
fn recycle_limit(fixed_limit: Option<u64>, growth_mb: u64, baseline_mb: u64) -> u64 {
    match fixed_limit {
        Some(0) => u64::MAX,
        Some(mb) => mb,
        None if growth_mb == 0 => u64::MAX,
        None => baseline_mb + growth_mb,
    }
}

/// Resident memory of a process in MB (`ps`, available on macOS and Linux; `None` elsewhere)
async fn rss_mb(pid: u32) -> Option<u64> {
    if cfg!(windows) {
        return None;
    }
    let out = Command::new("ps").args(["-o", "rss=", "-p", &pid.to_string()]).output().await.ok()?;
    let kb: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
    Some(kb / 1024)
}

// ---------- runner scripts (tests, fallback) ----------

/// Caps concurrent one-off `bun` processes so fallback paths (e.g. `COM_DEPS_PROCESS=0`,
/// `COM_WORKER=0`, or a bundler crash under many concurrent requests) never fork-bomb the machine.
fn spawn_once_limiter() -> &'static tokio::sync::Semaphore {
    static LIMITER: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    LIMITER.get_or_init(|| {
        let max = env_number("COM_MAX_SPAWN_ONCE", 4).max(1) as usize;
        tokio::sync::Semaphore::new(max)
    })
}

/// One-off `bun -e <script>`: the pre-worker behaviour, kept as a fallback. No Node fallback: the
/// scripts import the `.ts` runtimes and use `Bun.*`
pub async fn spawn_once(root: &Path, script: &str) -> Result<ScriptOutput, String> {
    let _permit = spawn_once_limiter().acquire().await.map_err(|e| e.to_string())?;
    let _ = write_runtime_files(root);
    let mut cmd = crate::rpc::bun_command();
    cmd.args(crate::store::bun_args(root)).arg("-e").arg(script).current_dir(root);
    apply_runner_env(&mut cmd, root);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Could not run Bun ({}): {e}", crate::rpc::find_bun_bin().display()))?;
    Ok(ScriptOutput {
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        success: output.status.success(),
    })
}

/// Runs an arbitrary runner script: in the worker (`eval`) when available, else in a one-off process
pub async fn run(root: &Path, script: &str) -> Result<ScriptOutput, String> {
    match call(root, "eval", serde_json::json!({ "script": script }), Vec::new()).await {
        Ok(reply) => Ok(ScriptOutput {
            stdout: reply.stdout().to_string(),
            stderr: reply.stderr().to_string(),
            success: reply.code() == 0 && reply.error().is_none(),
        }),
        Err(WorkerError::Failed(e)) => Ok(ScriptOutput { stdout: String::new(), stderr: e, success: false }),
        Err(WorkerError::Unavailable(_)) => spawn_once(root, script).await,
    }
}

#[cfg(test)]
mod tests {
    use super::recycle_limit;

    /// A worker that cannot follow its input any more must exit, so the next request starts another:
    /// left running, it looks alive and every request waits for `REQUEST_TIMEOUT`
    #[tokio::test]
    async fn a_worker_that_reads_a_broken_frame_is_replaced() {
        use tokio::io::AsyncWriteExt;
        if std::process::Command::new(crate::rpc::find_bun_bin()).arg("--version").output().is_err() {
            return;
        }
        let root = std::env::temp_dir().join(format!("nata_broken_frame_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        super::run(&root, "1;").await.unwrap();

        let handle = super::acquire(&root).await.unwrap().0.clone();
        let mut frame = super::encode_frame(super::KIND_REQUEST, 1, &serde_json::json!({ "cmd": "eval" }), &[]);
        let last = frame.len() - 1;
        frame[last] = b'"'; // the JSON no longer parses
        {
            let mut stdin = handle.stdin.lock().await;
            stdin.write_all(&frame).await.unwrap();
            stdin.flush().await.unwrap();
        }
        for _ in 0..100 {
            if !handle.is_alive() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!handle.is_alive(), "the worker kept running after a broken frame");
        let next = super::run(&root, "1;").await.unwrap();
        assert!(next.success, "{}", next.stderr);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// `while (true) {}` in server code: no other request is answered. A slow request that gives the
    /// event loop back is left alone
    #[tokio::test]
    async fn a_worker_stuck_in_a_loop_is_replaced() {
        if std::process::Command::new(crate::rpc::find_bun_bin()).arg("--version").output().is_err() {
            return;
        }
        let root = std::env::temp_dir().join(format!("nata_stuck_{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let slow = tokio::spawn({
            let root = root.clone();
            async move { super::run(&root, "await Bun.sleep(1500);").await.unwrap() }
        });
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        let handle = super::acquire(&root).await.unwrap().0.clone();
        assert!(!handle.replace_stuck().await);
        let slow = slow.await.unwrap();
        assert!(slow.success, "{}", slow.stderr);

        // Long work that ends (a big file, a heavy query) is not a loop
        let busy = tokio::spawn({
            let root = root.clone();
            async move { super::run(&root, "const end = Date.now() + 4000; while (Date.now() < end) {}").await.unwrap() }
        });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(!handle.replace_stuck().await);
        let busy = busy.await.unwrap();
        assert!(busy.success, "{}", busy.stderr);

        let stuck = tokio::spawn({
            let root = root.clone();
            async move { super::run(&root, "while (true) {}").await.unwrap() }
        });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(handle.replace_stuck().await);
        let failed = stuck.await.unwrap();
        assert!(!failed.success && failed.stderr.contains("chạy mãi không dừng"), "{}", failed.stderr);
        let next = super::run(&root, "1;").await.unwrap();
        assert!(next.success, "{}", next.stderr);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_stuck_worker_blames_one_place_only_when_it_is_sure() {
        let message = |labels: &[&str]| super::stuck_message(labels.iter().map(|l| l.to_string()).collect());
        assert!(message(&["trang /a"]).starts_with("Đoạn code trong trang /a chạy mãi không dừng, "));
        assert!(message(&["trang /a", "trang /a"]).starts_with("Đoạn code trong trang /a "));
        assert!(message(&["app/api/ai/route.ts", "excel → read", "trang /"])
            .starts_with("Có thể một trong những đoạn code này chạy mãi không dừng: app/api/ai/route.ts, excel → read hoặc trang /, "));
    }

    #[test]
    fn idle_workers_are_replaced_on_growth_from_their_first_measure() {
        // A worker that starts at 230MB (React + PGlite) is not replaced for being itself
        assert_eq!(recycle_limit(None, 150, 230), 380);
        // A fixed limit, when set, wins; 0 turns either off
        assert_eq!(recycle_limit(Some(200), 150, 230), 200);
        assert_eq!(recycle_limit(Some(0), 150, 230), u64::MAX);
        assert_eq!(recycle_limit(None, 0, 230), u64::MAX);
    }
}
