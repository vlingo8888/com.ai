/**
 * Puts the engine built from the pglite repo (`PGLITE_DIR`, default ../pglite) in node_modules/@pglite/core,
 * in place of the npm copy: @pglite/core 1.0.0 on npm has no CREATE SCHEMA, so `com test` / `com dev` / `com db pull`
 * cannot handle a tool's own schema ("diem_danh.checkins"). The global `com` linked to this repo uses it too.
 *
 * Same steps as COM Studio's bundle (mac_win/hapico_mac/scripts/prepare-runtime.ts): JS built from src/, native addon
 * from crates/pglite-rs (build it with `bun run build` in the pglite repo). Run again after `bun install`, which puts
 * the npm copy back.
 *
 *   bun run pglite:local
 */
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "fs";
import { join, resolve } from "path";

const root = resolve(import.meta.dir, "..");
const pgliteDir = resolve(process.env.PGLITE_DIR || join(root, "..", "pglite"));
const target = `${process.platform}-${process.arch}`;
const addon = join(pgliteDir, "crates/pglite-rs", `pglite.${target}.node`);

const fail = (msg: string) => {
  console.error(`✖ ${msg}`);
  process.exit(1);
};
if (!existsSync(join(pgliteDir, "src/index.ts"))) fail(`No pglite repo at ${pgliteDir} (set PGLITE_DIR)`);
if (!existsSync(addon)) fail(`${addon} is missing: run \`bun run build\` in ${pgliteDir}`);

/** Files under `dir` changed after `time` */
const newerThan = (dir: string, time: number): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
    const p = join(dir, e.name);
    return n + (e.isDirectory() ? newerThan(p, time) : statSync(p).mtimeMs > time ? 1 : 0);
  }, 0);
const stale = newerThan(join(pgliteDir, "crates/pglite-rs/src"), statSync(addon).mtimeMs);
if (stale) console.warn(`⚠ The addon is older than ${stale} source file(s): run \`bun run build\` in ${pgliteDir}`);

const pkgDir = join(root, "node_modules/@pglite/core");
rmSync(pkgDir, { recursive: true, force: true });
mkdirSync(join(pkgDir, "dist"), { recursive: true });
// The loader looks for `pglite.<platform>-<arch>.node` next to dist/index.js
await $`bun build src/index.ts --outdir ${join(pkgDir, "dist")} --target node --external ${"*.node"}`.cwd(pgliteDir).quiet();
cpSync(join(pgliteDir, "package.json"), join(pkgDir, "package.json"));
cpSync(addon, join(pkgDir, "dist", `pglite.${target}.node`));

// Check: the engine loads and knows schemas
const { PGLite } = await import(join(pkgDir, "dist/index.js"));
const db = new PGLite();
await db.exec("CREATE SCHEMA IF NOT EXISTS probe; CREATE TABLE probe.t (id INTEGER PRIMARY KEY);");
await db.query("SELECT * FROM probe.t");
const sha = (await $`git -C ${pgliteDir} rev-parse --short HEAD`.quiet().nothrow().text()).trim();
console.log(`✓ @pglite/core from ${pgliteDir}${sha ? ` (${sha})` : ""} → ${pkgDir}`);
