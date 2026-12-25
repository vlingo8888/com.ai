// The app's `public/` folder, published like Next.js serves it: `public/figma/a.png` at
// `https://<app>/figma/a.png`. The publisher keeps the files by content hash, so a publish sends
// only the files the current deploy does not have yet.
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";

/** Same limits as publisher-static-rs (src/publish.rs) */
export const PUBLIC_LIMITS = {
  files: 2000,
  fileBytes: 20 * 1024 * 1024,
  newBytes: 45 * 1024 * 1024,
};

const SKIP_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export interface PublicEntry {
  /** URL path, decoded and NFC: "/figma/a.png" */
  path: string;
  /** sha256, lower-case hex */
  hash: string;
  file: string;
  size: number;
}

export interface PublicFilePayload {
  path: string;
  hash: string;
  base64?: string;
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Every file of `<root>/public` (dotfiles skipped, except `.well-known/`). */
export function collectPublicFiles(root: string): PublicEntry[] {
  const dir = join(root, "public");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out: PublicEntry[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      if (SKIP_NAMES.has(name)) continue;
      if (name.startsWith(".") && !(current === dir && name === ".well-known")) continue;
      const file = join(current, name);
      const stat = statSync(file);
      if (stat.isDirectory()) {
        walk(file);
        continue;
      }
      if (!stat.isFile()) continue;
      // macOS file names are NFD; browsers ask for NFC
      const path = ("/" + relative(dir, file).split(sep).join("/")).normalize("NFC");
      if (stat.size > PUBLIC_LIMITS.fileBytes) {
        throw new Error(`public${path} is larger than ${mb(PUBLIC_LIMITS.fileBytes)} MB: host it elsewhere and link to it`);
      }
      const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
      out.push({ path, hash, file, size: stat.size });
      if (out.length > PUBLIC_LIMITS.files) {
        throw new Error(`public/ has more than ${PUBLIC_LIMITS.files} files`);
      }
    }
  };
  walk(dir);
  return out;
}

/** Whether the current deploy (`path → hash`) already serves exactly these files. */
export function samePublicFiles(entries: PublicEntry[], current: Record<string, string>): boolean {
  return entries.length === Object.keys(current).length && entries.every((e) => current[e.path] === e.hash);
}

/** The `public` field of a publish: content only for hashes the current deploy does not have. */
export function publicPayload(entries: PublicEntry[], current: Record<string, string>): PublicFilePayload[] {
  const known = new Set(Object.values(current));
  let newBytes = 0;
  return entries.map(({ path, hash, file, size }) => {
    // Copies in this publish all carry their content: the stored name has the path's extension
    if (known.has(hash)) return { path, hash };
    newBytes += size;
    if (newBytes > PUBLIC_LIMITS.newBytes) {
      throw new Error(
        `public/ has more than ${mb(PUBLIC_LIMITS.newBytes)} MB of new files: publish again after removing some, or host large media elsewhere`
      );
    }
    return { path, hash, base64: readFileSync(file).toString("base64") };
  });
}

/** A path given to `--remove-public`, as the site names it: relative to `public/`, or as the warning shows it ("public/a.png") */
export function publicSitePath(path: string, current: Record<string, string>): string {
  const own = `/${path.normalize("NFC").replace(/^(\.?\/)+/, "")}`;
  return !(own in current) && own.startsWith("/public/") ? own.slice("/public".length) : own;
}

/**
 * Files of the current deploy that this computer does not have and did not delete: put there from another
 * computer. They stay on the site; `removed` tells what was deleted here.
 */
export function keptPublicFiles(entries: PublicEntry[], current: Record<string, string>, removed: (path: string) => boolean): PublicEntry[] {
  const local = new Set(entries.map((e) => e.path));
  return Object.entries(current)
    .filter(([path]) => !local.has(path) && !removed(path))
    .map(([path, hash]) => ({ path, hash, file: "", size: 0 }));
}
