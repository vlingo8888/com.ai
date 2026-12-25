/**
 * One install at a time per project. The engine runs several `com pkg add` at once (one per missing package)
 * and `com dev` installs too: without this each rewrote package.json from its own copy and entries were lost.
 *
 * `.nata/install.lock` holds the owner's pid; the owner touches it while it works, so a crash or a killed
 * process never blocks the next one.
 */
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from "fs";
import { join } from "path";

const HEARTBEAT_MS = 5_000;
/** No sign of life for this long: abandoned, even when its pid now belongs to another program */
const STALE_MS = 90_000;
const RETRY_MS = 60;

const lockPath = (projectDir: string) => join(projectDir, ".nata", "install.lock");

/** Chains the calls of this process: they share a pid, and the lock is not re-entrant */
const queues = new Map<string, Promise<unknown>>();

function tryLock(path: string): boolean {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (error: any) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

function isStale(path: string): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number(readFileSync(path, "utf-8"));
    // Created a moment ago, its pid not written yet
    if (!pid) return age > 5_000;
    if (age > STALE_MS) return true;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error: any) {
      return error?.code === "ESRCH";
    }
  } catch {
    // Released meanwhile
    return false;
  }
}

async function locked<T>(projectDir: string, work: () => Promise<T>): Promise<T> {
  const path = lockPath(projectDir);
  try {
    mkdirSync(join(projectDir, ".nata"), { recursive: true });
    while (!tryLock(path)) {
      if (isStale(path)) rmSync(path, { force: true });
      else await Bun.sleep(RETRY_MS + Math.random() * RETRY_MS);
    }
  } catch {
    // A folder that cannot hold the lock (read-only): install as before
    return work();
  }
  const beat = setInterval(() => {
    try {
      utimesSync(path, new Date(), new Date());
    } catch {}
  }, HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(beat);
    rmSync(path, { force: true });
  }
}

/** Runs `work` while no other process changes the packages of this project */
export function withProjectLock<T>(projectDir: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(projectDir) ?? Promise.resolve();
  const run = before.catch(() => {}).then(() => locked(projectDir, work));
  queues.set(projectDir, run);
  return run.finally(() => {
    if (queues.get(projectDir) === run) queues.delete(projectDir);
  });
}
