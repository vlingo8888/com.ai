/**
 * Save / clone through the cloud's commits (api-rs `commits_api.rs`): every save is a version,
 * files are content-addressed (sha256), only files the cloud does not have yet are uploaded, and
 * images / fonts travel with the code. Servers without the commit API fall back to raw_files.
 */
import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, extname, join, relative } from "path";
import type { CommitFile, CommitInfo, CreateCommitResponse, NataApiClient } from "../core/api";
import type { LocalViewConfig } from "../core/config";
import { compileAllEs5 } from "../core/es5";
import { studioEvent } from "../core/studio";
import { IGNORED_DIRS, IGNORED_EXTENSIONS, IGNORED_FILES, isBinaryFile, isCodeFile } from "./save";

/** Same limits as the server (code-store MAX_FILE_BYTES / MAX_PROJECT_BYTES) */
export const COMMIT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const COMMIT_MAX_PROJECT_BYTES = 10 * 1024 * 1024;
const PARALLEL = 8;

export const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export interface LocalFile {
  path: string;
  data: Uint8Array;
  /** UTF-8 text, for files that are not binary */
  text?: string;
}

/** Every file a commit would hold (text and binary), with the same ignore rules as `com save` */
export function scanForCommit(dir: string, skipped: string[] = [], codeOnly = false, baseDir = dir): LocalFile[] {
  const out: LocalFile[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      out.push(...scanForCommit(full, skipped, codeOnly, baseDir));
      continue;
    }
    if (!entry.isFile()) continue;
    if (IGNORED_FILES.has(entry.name)) continue;
    if (entry.name === ".env" || entry.name.startsWith(".env.")) continue;
    if (IGNORED_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
    if (codeOnly && !isCodeFile(entry.name)) {
      skipped.push(rel);
      continue;
    }
    try {
      if (statSync(full).size > COMMIT_MAX_FILE_BYTES) {
        skipped.push(rel);
        continue;
      }
      const data = readFileSync(full);
      const file: LocalFile = { path: rel, data: new Uint8Array(data) };
      if (!isBinaryFile(rel, data)) file.text = data.toString("utf-8");
      out.push(file);
    } catch {
      // unreadable: skip
    }
  }
  skipped.sort((a, b) => a.localeCompare(b));
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Runs `fn` over `items`, `PARALLEL` at a time */
async function pool<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

export interface DownloadedFile {
  path: string;
  data: Uint8Array;
  text?: string;
  hash: string;
}

/** Contents of every file of a commit (text and binary) */
export async function downloadCommit(client: NataApiClient, viewId: number, commit: CommitInfo): Promise<DownloadedFile[]> {
  if (!commit.id) return [];
  const id = commit.id;
  return pool(commit.files, async (f) => {
    const data = await client.getCommitBlob(viewId, id, f.hash);
    if (sha256(data) !== f.hash) throw new Error(`Downloaded ${f.path} does not match its hash`);
    const file: DownloadedFile = { path: f.path, data, hash: f.hash };
    if (!isBinaryFile(f.path, Buffer.from(data))) file.text = Buffer.from(data).toString("utf-8");
    return file;
  });
}

/** Writes downloaded files under `dir` (paths are checked: nothing outside `dir`) */
export async function writeFiles(dir: string, files: DownloadedFile[]): Promise<void> {
  for (const f of files) {
    const clean = f.path.replace(/^\.?\//, "");
    if (!clean || clean.split("/").some((s) => s === ".." || s === "")) continue;
    const full = join(dir, clean);
    mkdirSync(dirname(full), { recursive: true });
    await Bun.write(full, f.data);
  }
}

export interface CommitPushResult {
  response: CreateCommitResponse;
  /** Files of the new version, for `.nata/view.json` */
  tracked: LocalViewConfig["files"];
  uploaded: number;
  uploadedBytes: number;
  failedEs5: Array<{ path: string; message: string }>;
  totalBytes: number;
}

/**
 * Saves the project as a new version. Like the old merge save: files of the cloud version that were
 * neither sent nor deleted here (skipped, or added by someone else) are kept. Returns `null` when the
 * server has no commit API (the caller uses raw_files).
 */
export async function pushAsCommit(
  client: NataApiClient,
  viewId: number,
  local: LocalFile[],
  deleted: string[],
  options: { baseCommit?: string; baseUpdatedAt?: string; message?: string; force?: boolean; head?: CommitInfo | null }
): Promise<CommitPushResult | null> {
  const head = options.head !== undefined ? options.head : await client.getHeadCommit(viewId);
  if (head === null) return null;
  studioEvent({ type: "save-progress", stage: "prepare", percent: 5 });

  const blobs = new Map<string, Uint8Array>();
  const manifest = new Map<string, CommitFile>();
  for (const f of head.files || []) manifest.set(f.path, f);
  for (const p of deleted) manifest.delete(p.replace(/^\.?\//, ""));

  const failedEs5: Array<{ path: string; message: string }> = [];
  const texts = local.filter((f) => f.text !== undefined).map((f) => ({ path: f.path, content: f.text! }));
  const es5ByPath = new Map<string, string>();
  if (texts.length > 0) {
    for (const f of compileAllEs5(texts, failedEs5)) {
      if (f.es5) es5ByPath.set(f.path, f.es5);
    }
  }
  for (const f of local) {
    const hash = sha256(f.data);
    blobs.set(hash, f.data);
    const entry: CommitFile = { path: f.path, hash, size: f.data.byteLength };
    const es5 = es5ByPath.get(f.path);
    if (es5) {
      const bytes = new TextEncoder().encode(es5);
      entry.es5 = sha256(bytes);
      blobs.set(entry.es5, bytes);
    }
    manifest.set(f.path, entry);
  }
  const files = [...manifest.values()].sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  if (totalBytes > COMMIT_MAX_PROJECT_BYTES) {
    const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 5).map((f) => ({ path: f.path, size: f.size }));
    studioEvent({ type: "save-too-large", totalBytes, limit: COMMIT_MAX_PROJECT_BYTES, largest });
    throw new Error(
      `The project is ${(totalBytes / 1024 / 1024).toFixed(1)} MB; the cloud keeps at most ${COMMIT_MAX_PROJECT_BYTES / 1024 / 1024} MB of source per app. Remove large files (videos, big images) and save again.`
    );
  }

  studioEvent({ type: "save-progress", stage: "prepare", percent: 15 });
  const missing = (await client.prepareCommit(viewId, files)) ?? [];
  // Upload = 20 → 90 % of the bar, by bytes
  const toUpload = missing.reduce((n, h) => n + (blobs.get(h)?.byteLength ?? 0), 0);
  let uploadedBytes = 0;
  let shown = -1;
  const reportUpload = () => {
    const percent = 20 + Math.floor((70 * uploadedBytes) / Math.max(1, toUpload));
    if (percent !== shown) studioEvent({ type: "save-progress", stage: "upload", percent: (shown = percent) });
  };
  reportUpload();
  await pool(missing, async (hash) => {
    const data = blobs.get(hash);
    if (!data) throw new Error(`The cloud lost a file (${hash.slice(0, 8)}); clone the project again`);
    await client.putBlob(viewId, hash, data);
    uploadedBytes += data.byteLength;
    reportUpload();
  });
  studioEvent({ type: "save-progress", stage: "commit", percent: 92 });

  const response = await client.createCommit(viewId, files, {
    baseCommit: options.baseCommit,
    baseUpdatedAt: options.baseUpdatedAt,
    message: options.message,
    force: options.force,
  });
  studioEvent({ type: "save-progress", stage: "done", percent: 100 });
  const tracked = files.map((f) => ({ path: f.path, size: f.size, checksum: f.hash }));
  return { response, tracked, uploaded: missing.length, uploadedBytes, failedEs5, totalBytes };
}
