// Com.AI.VN dependency pre-bundler, run in a one-off Bun process per package version (results are
// cached in ~/.com/cache/deps/ and linked into .nata/deps/), so Bun.build's memory never stays in the long-lived worker.
//
//   bun -e 'import { bundleDependency } from ".nata/deps_bundler.ts"; ...'

import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join, relative, resolve, sep } from "path";

const nataDir = join(process.cwd(), ".nata");

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// Import/export statements emitted by Bun.build, possibly spanning lines (`import {\n a,\n b\n} from "x"`)
// or minified (`import{a}from"x"`). Anchored to line starts and limited to import-clause characters, so
// string literals that merely contain `from "x"` (e.g. React's error messages) are left alone.
const BARE_STATIC_IMPORT = /^((?:import|export)\s*(?:[\w\s{},*$]*?\bfrom\s*)?)(["'])(?![a-z]+:)([^"'./][^"']*)\2/gm;
// Lazy chunks: `import("x")`
const BARE_DYNAMIC_IMPORT = /\bimport\(\s*(["'])(?![a-z]+:)([^"'./][^"']*)\1\s*\)/g;
// The same statements importing a relative path (`./react.js`)
const RELATIVE_STATIC_IMPORT = /^((?:import|export)\s*(?:[\w\s{},*$]*?\bfrom\s*)?)(["'])(\.\.?\/[^"']*)\2/gm;
const RELATIVE_DYNAMIC_IMPORT = /\bimport\(\s*(["'])(\.\.?\/[^"']*)\1\s*\)/g;

/**
 * CommonJS view of a dependency bundle for `require()` callers. A CJS package's bundle default-exports
 * its original `module.exports` (every named export is also a property of it): return that object, so
 * callers share and may mutate it exactly as in Node. Otherwise (an ESM package) return the namespace.
 * The conditional also keeps Bun from collapsing the shim back into a constant `import * as` binding.
 */
function requireShim(url: string): string {
  return [
    // A static import (not require) so Bun emits a real ESM import instead of a runtime `__require`
    `import * as m from ${JSON.stringify(url)};`,
    `const d = m.default;`,
    `const isCjs = d !== null && (typeof d === "object" || typeof d === "function") && Object.keys(m).every((k) => k === "default" || k in d);`,
    `module.exports = isCjs ? d : m;`,
  ].join("\n");
}

/**
 * A file path rather than a package name. Bare-specifier filters (`/^[^./]/`) skip POSIX paths, but
 * also match Windows ones (`E:\\app\\node_modules\\react\\index.js`, entry points included)
 */
export function isFilePath(spec: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith("\\\\");
}

const importerSources = new Map<string, string>();

function importerSource(importer: string): string {
  let source = importerSources.get(importer);
  if (source === undefined) {
    try {
      source = readFileSync(importer, "utf-8");
    } catch {
      source = "";
    }
    importerSources.set(importer, source);
  }
  return source;
}

/** Whether `importer` loads `specifier` with a CommonJS `require("specifier")` call */
function requiresSpecifier(importer: string, specifier: string): boolean {
  if (!importer) return false;
  const source = importerSource(importer);
  return source.includes(`require("${specifier}")`) || source.includes(`require('${specifier}')`);
}

const STAR_REEXPORT = /export\s*\*\s*from\s*(["'])([^"']+)\1/g;

/** Whether `importer` has `export * from "specifier"` (not `export * as name from`) */
function reexportsAll(importer: string, specifier: string): boolean {
  if (!importer) return false;
  for (const m of importerSource(importer).matchAll(STAR_REEXPORT)) if (m[2] === specifier) return true;
  return false;
}

/**
 * The names an ES module exports, following its relative `export * from` (which leave out `default`).
 * Null when a star re-export cannot be followed (a bare package): its names are unknown.
 */
function esmExportNames(file: string, seen = new Set<string>()): Set<string> | null {
  const names = new Set<string>();
  if (seen.has(file)) return names;
  seen.add(file);
  let source: string;
  try {
    source = readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  for (const name of new Bun.Transpiler({ loader: "jsx" }).scan(source).exports) names.add(name);
  for (const m of source.matchAll(STAR_REEXPORT)) {
    if (!m[2].startsWith(".")) return null;
    let target: string;
    try {
      target = realpathSync(Bun.resolveSync(m[2], dirname(file)));
    } catch {
      return null;
    }
    const inner = esmExportNames(target, seen);
    if (inner === null) return null;
    for (const name of inner) if (name !== "default") names.add(name);
  }
  return names;
}

/** Points every bare specifier left external by Bun.build at the dev server's dependency endpoint */
export function rewriteBareImports(code: string): string {
  return code
    .replace(BARE_STATIC_IMPORT, (_m, prefix, quote, bare) => `${prefix}${quote}/_nata/deps/${bare}${quote}`)
    .replace(BARE_DYNAMIC_IMPORT, (_m, quote, bare) => `import(${quote}/_nata/deps/${bare}${quote})`);
}

/** Points relative imports left external (`./react.js`) at the package specifier exposing that file */
export function rewriteSiblingImports(code: string, siblings: Map<string, string>): string {
  if (siblings.size === 0) return code;
  const target = (rel: string) => siblings.get(rel);
  return code
    .replace(RELATIVE_STATIC_IMPORT, (m, prefix, quote, rel) => (target(rel) ? `${prefix}${quote}/_nata/deps/${target(rel)}${quote}` : m))
    .replace(RELATIVE_DYNAMIC_IMPORT, (m, quote, rel) => (target(rel) ? `import(${quote}/_nata/deps/${target(rel)}${quote})` : m));
}

/**
 * Bundles one package specifier for the browser. CommonJS packages get explicit named exports
 * (read from the module itself), and every other bare import stays external, rewritten to
 * `/_nata/deps/<specifier>` so shared packages such as React are loaded exactly once.
 */
/**
 * The file Bun.build picks for `spec` with browser conditions (package `exports`, `browser`, `module`
 * fields), found by letting Bun resolve it from a probe entry and recording the first file it loads.
 */
async function resolveForBrowser(spec: string, probe: string, nodeEnv: string): Promise<string | null> {
  writeFileSync(probe, `export * from ${JSON.stringify(spec)};\n`);
  let resolved: string | null = null;
  await Bun.build({
    entrypoints: [probe],
    target: "browser",
    format: "esm",
    conditions: envConditions(nodeEnv),
    plugins: [
      {
        name: "nata-probe",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => (args.importer === probe || args.path.startsWith("#") || isFilePath(args.path) ? undefined : { path: args.path, external: true }));
          build.onLoad({ filter: /.*/ }, (args) => {
            if (!resolved && args.path !== probe) resolved = args.path;
            return undefined;
          });
        },
      },
    ],
  }).catch(() => null);
  return resolved;
}

/**
 * Where the packages of `resolveDir` are: its node_modules, or for a project on the shared store
 * (no node_modules) the links `COM_PACKAGES_DIR` names (store.rs)
 */
/** The project whose sources import the package: `resolveDir`, or the project of `<project>/.nata/modules` */
function projectOf(resolveDir: string): string {
  return basename(resolveDir) === "modules" && basename(dirname(resolveDir)) === ".nata" ? dirname(dirname(resolveDir)) : resolveDir;
}

export function modulesDir(resolveDir: string): string {
  const own = join(resolveDir, "node_modules");
  const store = process.env.COM_PACKAGES_DIR;
  return store && !existsSync(own) && resolve(resolveDir) === resolve(process.cwd()) ? store : own;
}

/** `<package>/<path to a file>` read from node_modules, whatever the package's `exports` say */
export function packageFile(spec: string, resolveDir: string): string | null {
  const [first, second] = spec.split("/");
  const depth = first.startsWith("@") ? 2 : 1;
  if (spec.split("/").length <= depth || spec.split("/").includes("..") || (depth === 2 && !second)) return null;
  const base = join(modulesDir(resolveDir), spec);
  for (const file of [base, base + ".js", base + ".mjs", base + ".cjs", join(base, "index.js")]) {
    try {
      if (statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

/**
 * A package whose files are separate modules in the browser: `spec` names one of its files (a barrel
 * import the compiler split, swc_compiler/barrel.rs), it declares `"sideEffects": false` and has no
 * `exports` map. Its relative imports then stay `/_nata/deps/<package>/<file>` imports, so modules the
 * package's files share (lucide-react's icon factory and context) exist once. `null` otherwise.
 */
export function perFilePackage(spec: string, file: string, resolveDir: string): { name: string; dir: string } | null {
  const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
  try {
    const dir = realpathSync(join(modulesDir(resolveDir), name));
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    if (manifest.sideEffects !== false || manifest.exports !== undefined) return null;
    return realpathSync(file).startsWith(dir + sep) ? { name, dir } : null;
  } catch {
    return null;
  }
}

/**
 * Whether `file` is an ES module. A file that only re-exports (`export * from "d3-shape"`, as
 * victory-vendor does) lists no named exports, so `import` statements count too: wrapping such a
 * file as CommonJS loses the re-exported namespace (`ReferenceError: Ae is not defined`).
 */
export function isEsmModule(file: string): boolean {
  if (file.endsWith(".mjs")) return true;
  if (file.endsWith(".cjs")) return false;
  try {
    const loader = /\.[mc]?tsx?$/.test(file) ? "tsx" : "jsx";
    const { exports, imports } = new Bun.Transpiler({ loader }).scan(readFileSync(file, "utf-8"));
    return exports.length > 0 || imports.some((i) => i.kind === "import-statement");
  } catch {
    return false;
  }
}

/**
 * Named exports of a CommonJS file read from its source (`exports.x = ...`), following
 * `module.exports = require("./...")` re-exports: for browser-only packages that cannot be imported on
 * the server to list their exports (e.g. react-server-dom-webpack/client.browser)
 */
function cjsExportNames(file: string, nodeEnv: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  let source = "";
  try {
    source = readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const [, name] of source.matchAll(/\bexports\.([A-Za-z_$][\w$]*)\s*=/g)) names.add(name);
  const reexports = [...source.matchAll(/module\.exports\s*=\s*require\(\s*["'](\.[^"']+)["']\s*\)/g)].map((m) => m[1]);
  const preferred = reexports.filter((r) => (nodeEnv === "production" ? !/development/.test(r) : !/production/.test(r)));
  for (const rel of preferred.length ? preferred : reexports) {
    try {
      const target = Bun.resolveSync(rel, dirname(file));
      for (const name of cjsExportNames(target, nodeEnv, seen)) names.add(name);
    } catch {}
  }
  return [...names].filter((n) => n !== "default" && n !== "__esModule");
}

/**
 * Files a package exposes as its own specifiers (`use-intl/react` → `.../dist/esm/development/react.js`),
 * read from package.json `exports` with the browser conditions. Each bundle keeps the others external,
 * so a module shared by two entries (use-intl's React context, imported by `use-intl` and `use-intl/react`)
 * exists once in the browser instead of once per bundle.
 */
/**
 * The `development` / `production` export condition for `nodeEnv`, given to Bun.build explicitly: Bun in
 * the browser (bun-rust) picked the `default` (production) files in development, while packageEntries
 * listed the development ones, so use-intl's React context was inlined into both `use-intl` and
 * `use-intl/react` and next-intl's `useTranslations` never found NextIntlClientProvider's context
 */
function envConditions(nodeEnv: string): string[] {
  return [nodeEnv === "production" ? "production" : "development"];
}

/**
 * `packageEntries` results shared by the bundles of one burst of requests; `null` outside a burst
 * (nothing is cached). Every bundle of a package needs the same entries, and finding them reads the
 * whole package (and, for wildcard exports, the project's sources): done again for each of the
 * hundreds of modules of react-aria or date-fns, it took over 90% of the bundling time.
 */
let burstEntries: Map<string, Map<string, string>> | null = null;

/** Starts (`true`) or ends (`false`) a burst: what it cached is dropped, since sources may change after it */
export function shareEntries(on: boolean) {
  burstEntries = on ? new Map() : null;
}

/**
 * Files of the package of `spec` that are modules of their own in the browser, with their specifier.
 * The result may be shared between bundles (see burstEntries): do not modify it.
 */
export function packageEntries(spec: string, resolveDir: string, nodeEnv: string): ReadonlyMap<string, string> {
  if (!burstEntries) return findPackageEntries(spec, resolveDir, nodeEnv);
  const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
  const packagesDir = modulesDir(resolveDir);
  // A package installed or upgraded during the burst changes one of these (`bun add` writes package.json)
  const stamps = [join(packagesDir, name, "package.json"), packagesDir, join(projectOf(resolveDir), "package.json")].map((file) => {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  });
  const key = JSON.stringify([name, resolveDir, nodeEnv, ...stamps]);
  let entries = burstEntries.get(key);
  if (!entries) {
    entries = findPackageEntries(spec, resolveDir, nodeEnv);
    burstEntries.set(key, entries);
  }
  return entries;
}

function findPackageEntries(spec: string, resolveDir: string, nodeEnv: string): Map<string, string> {
  const entries = new Map<string, string>();
  const parts = spec.split("/");
  const name = parts.slice(0, spec.startsWith("@") ? 2 : 1).join("/");
  let pkgDir: string;
  let exports: unknown;
  try {
    pkgDir = realpathSync(join(modulesDir(resolveDir), name));
    exports = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")).exports;
  } catch {
    return entries;
  }
  if (!exports || typeof exports !== "object" || Array.isArray(exports)) return entries;
  const conditions = new Set(["browser", "import", "module", nodeEnv === "production" ? "production" : "development", "default"]);
  // The other environment's file of each entry too (when no other entry claims it): whichever file a
  // bundler resolves, a module shared by two entries still stays one module in the browser
  const other = new Set(["browser", "import", "module", nodeEnv === "production" ? "development" : "production", "default"]);
  const pickWith = (set: Set<string>, target: unknown): string | null => {
    if (typeof target === "string") return target;
    if (Array.isArray(target)) return target.map((t) => pickWith(set, t)).find((t) => t !== null) ?? null;
    if (target && typeof target === "object") {
      for (const [key, value] of Object.entries(target)) {
        if (set.has(key)) {
          const picked = pickWith(set, value);
          if (picked !== null) return picked;
        }
      }
    }
    return null;
  };
  const pick = (target: unknown) => pickWith(conditions, target);
  // `exports: { "import": ..., "default": ... }` is the package root alone
  const map = Object.keys(exports).every((k) => k.startsWith(".")) ? (exports as Record<string, unknown>) : { ".": exports };
  const wildcards: [string, string][] = [];
  const alternates: [string, string][] = [];
  for (const [subpath, target] of Object.entries(map)) {
    if (subpath === "./package.json") continue;
    const alt = pickWith(other, target);
    if (alt && /\.[mc]?js$/.test(alt) && !subpath.includes("*")) {
      try {
        alternates.push([realpathSync(join(pkgDir, alt)), subpath === "." ? name : name + subpath.slice(1)]);
      } catch {}
    }
    const file = pick(target);
    if (!file || !/\.[mc]?js$/.test(file)) continue;
    if (subpath.includes("*")) {
      if (subpath.split("*").length === 2 && file.split("*").length === 2) wildcards.push([subpath, file]);
      continue;
    }
    try {
      entries.set(realpathSync(join(pkgDir, file)), subpath === "." ? name : name + subpath.slice(1));
    } catch {}
  }
  for (const [file, specifier] of alternates) if (!entries.has(file)) entries.set(file, specifier);
  if (wildcards.length > 0) addWildcardEntries(entries, name, pkgDir, resolveDir, wildcards);
  addSharedFiles(entries, name, pkgDir);
  return entries;
}

/** Shared files per package and set of entries: reading a package's imports again for each of its entries is slow */
const sharedFilesCache = new Map<string, Map<string, string>>();

/**
 * Files the package does not export but several of its entries reach (the files with react-aria's React
 * contexts): each bundle would get its own copy, and a provider of one entry is invisible to another.
 * They become modules of their own, requested by path (`react-aria/dist/...`, see packageFile). A file
 * only one module reaches stays part of it, so only what is really shared costs a request.
 */
function addSharedFiles(entries: Map<string, string>, name: string, pkgDir: string) {
  if (new Set(entries.values()).size < 2) return;
  const manifestFile = join(pkgDir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf-8"));
  // `browser: { "./a.js": "./b.js" }` replaces files as they are imported: by path, the original would load
  if (manifest.browser && typeof manifest.browser === "object") return;
  const key = [pkgDir, manifest.version, statSync(manifestFile).mtimeMs, ...[...entries].map((e) => e.join("=")).sort()].join("\n");
  let shared = sharedFilesCache.get(key);
  if (!shared) {
    shared = findSharedFiles(entries, name, pkgDir);
    sharedFilesCache.set(key, shared);
  }
  for (const [file, spec] of shared) entries.set(file, spec);
}

/**
 * Above this many internal shared files, do not split them into separate `/_nata/deps/...` modules:
 * barrel icon packs (`lucide-react`, `@phosphor-icons/react`) have two entry points (`.` and `./icons`
 * or `./dist/ssr`) that both reach 1,500+ icon files; turning every icon into its own module forces the
 * browser and prefetcher to bundle and fetch thousands of files before the page can hydrate.
 */
const SHARED_FILES_LIMIT = 300;

function findSharedFiles(entries: Map<string, string>, name: string, pkgDir: string): Map<string, string> {
  const transpiler = new Bun.Transpiler({ loader: "jsx" });
  const importsOf = new Map<string, string[]>();
  const imports = (file: string): string[] => {
    let found = importsOf.get(file);
    if (found) return found;
    found = [];
    importsOf.set(file, found);
    try {
      for (const { path, kind } of transpiler.scanImports(readFileSync(file, "utf-8"))) {
        if (!/^\.\.?\//.test(path) || (kind !== "import-statement" && kind !== "dynamic-import")) continue;
        try {
          const target = realpathSync(Bun.resolveSync(path, dirname(file)));
          if (target.startsWith(pkgDir + sep) && /\.m?js$/.test(target)) found.push(target);
        } catch {}
      }
    } catch {}
    return found;
  };
  const specOf = (file: string) => name + "/" + relative(pkgDir, file).split(sep).join("/");
  // Only what the dev server can serve as a module of its own (`is_valid_specifier` in deps.rs)
  const canShare = (file: string) => {
    const spec = specOf(file);
    return /^[\w@./-]+$/.test(spec) && !spec.includes("/node_modules/") && isEsmModule(file);
  };

  // Each module, with the files bundled into it. A file that two modules reach becomes a module, unless
  // all its importers are reached by the same ones: it may then belong to one of those importers once
  // they are modules, which the next round finds out
  const shared = new Map<string, string>();
  const rejected = new Set<string>();
  for (;;) {
    const modules = new Map([...entries, ...shared]);
    const reachedBy = new Map<string, Set<string>>();
    const importers = new Map<string, Set<string>>();
    for (const [root, owner] of modules) {
      const stack = [root];
      const seen = new Set(stack);
      while (stack.length) {
        const from = stack.pop()!;
        for (const file of imports(from)) {
          if (modules.has(file)) continue;
          if (!importers.has(file)) importers.set(file, new Set());
          importers.get(file)!.add(from);
          if (seen.has(file)) continue;
          seen.add(file);
          stack.push(file);
          if (!reachedBy.has(file)) reachedBy.set(file, new Set());
          reachedBy.get(file)!.add(owner);
        }
      }
    }
    const candidates = [...reachedBy.keys()].filter((file) => reachedBy.get(file)!.size > 1 && !rejected.has(file));
    const same = (a: Set<string>, b: Set<string> | undefined) => b !== undefined && a.size === b.size && [...a].every((x) => b.has(x));
    let next = candidates.filter((file) => [...importers.get(file)!].some((from) => !same(reachedBy.get(file)!, reachedBy.get(from))));
    // Only files behind one that cannot be shared (CommonJS) are left
    if (next.length === 0) next = candidates;
    if (next.length === 0) return shared;
    if (shared.size + next.length > SHARED_FILES_LIMIT) return new Map();
    for (const file of next) {
      if (canShare(file)) shared.set(file, specOf(file));
      else rejected.add(file);
    }
  }
}

/** Above this many files a used wildcard (`lucide-react/icons/*`) shares only the files imported by name */
const WILDCARD_EXPAND_LIMIT = 500;
const SOURCE_FILE = /\.(?:[mc]?[jt]sx?)$/;
const SKIPPED_DIRS = new Set(["node_modules", ".nata", ".git", ".next", "dist", "build", "out", "coverage"]);

function sourceFiles(dir: string, out: string[], limit: number, skip: Set<string>) {
  let items: import("fs").Dirent[];
  try {
    items = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    if (out.length >= limit) return;
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      if (!skip.has(item.name) && !item.name.startsWith(".")) sourceFiles(path, out, limit, skip);
    } else if (SOURCE_FILE.test(item.name) && !item.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
}

/**
 * Subpath specifiers of `name` (`konva/lib/Core.js`) imported by the project's sources and by the
 * installed packages that depend on `name` (react-konva)
 */
function importedSubpaths(name: string, resolveDir: string): Set<string> {
  const files: string[] = [];
  sourceFiles(projectOf(resolveDir), files, 20_000, SKIPPED_DIRS);
  const packagesDir = modulesDir(resolveDir);
  let packages: string[] = [];
  try {
    packages = readdirSync(packagesDir).flatMap((p) => (p.startsWith("@") ? readdirSync(join(packagesDir, p)).map((s) => `${p}/${s}`) : [p]));
  } catch {}
  for (const pkg of packages) {
    try {
      const json = JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf-8"));
      const deps = { ...json.dependencies, ...json.peerDependencies, ...json.optionalDependencies };
      if (pkg !== name && name in deps) sourceFiles(realpathSync(join(packagesDir, pkg)), files, files.length + 5_000, new Set(["node_modules"]));
    } catch {}
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`["'](${escaped}/[^"'\\s]+)["']`, "g");
  const found = new Set<string>();
  for (const file of files) {
    let code: string;
    try {
      code = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!code.includes(name + "/")) continue;
    for (const match of code.matchAll(pattern)) found.add(match[1]);
  }
  return found;
}

/**
 * Wildcard `exports` (`"./lib/*": "./lib/*.js"`) that something imports by subpath: konva's own entry
 * pulls in `./_CoreInternals.js` while react-konva imports `konva/lib/Core.js`, so unless every file of the
 * pattern is one shared module, the browser gets two Konva objects and two sets of Node classes. A
 * wildcard nothing imports adds nothing, a large one only the files imported by name.
 */
function addWildcardEntries(entries: Map<string, string>, name: string, pkgDir: string, resolveDir: string, wildcards: [string, string][]) {
  const used = [...importedSubpaths(name, resolveDir)];
  for (const [subpath, target] of wildcards) {
    const [subPrefix, subSuffix] = subpath.slice(1).split("*");
    const [fileMatchPrefix, fileSuffix] = target.split("*");
    const matched = used.filter((spec) => {
      const rest = spec.slice(name.length);
      return rest.startsWith(subPrefix) && rest.endsWith(subSuffix) && rest.length >= subPrefix.length + subSuffix.length;
    });
    if (matched.length === 0) continue;
    const specFor = (file: string) => {
      const rel = "./" + relative(pkgDir, file).split(sep).join("/");
      if (!rel.startsWith(fileMatchPrefix) || !rel.endsWith(fileSuffix)) return null;
      return name + subPrefix + rel.slice(fileMatchPrefix.length, rel.length - fileSuffix.length) + subSuffix;
    };
    const files: string[] = [];
    sourceFiles(join(pkgDir, dirname(fileMatchPrefix + "x")), files, WILDCARD_EXPAND_LIMIT + 1, new Set(["node_modules"]));
    const all = files.length <= WILDCARD_EXPAND_LIMIT;
    for (const file of files) {
      const spec = specFor(file);
      if (!spec || (!all && !matched.includes(spec))) continue;
      const real = realpathSync(file);
      // One specifier per file: the spelling dependents use (`konva/lib/Core.js`, not `konva/lib/Core`)
      if (!entries.has(real) || matched.includes(spec)) entries.set(real, spec);
    }
  }
}

/**
 * Bundles one package specifier for the browser. Every other bare import stays external, rewritten to
 * `/_nata/deps/<specifier>`, so shared packages such as React are loaded exactly once.
 *
 * - ESM packages are bundled from their own entry file, which keeps their exports exactly as written
 *   (including `export * from "<other package>"`, which Bun mishandles inside a wrapper module).
 * - CommonJS packages get a wrapper entry with explicit named exports (read from the module itself)
 *   and a default export of `module.exports`.
 *
 * `rolldown` is the path of Rolldown's module (installed by the engine, see deps.rs); without it the
 * package is bundled with Bun.build.
 */
export async function bundleDependency(input: {
  spec: string;
  outFile: string;
  sharedFile?: string;
  nodeEnv?: string;
  resolveDir?: string;
  rolldown?: string;
}) {
  const { spec, outFile } = input;
  const nodeEnv = input.nodeEnv || "development";
  // The framework's React (see framework_react.rs) is resolved from its own install directory
  const resolveDir = input.resolveDir || process.cwd();

  const entryDir = input.resolveDir ? join(input.resolveDir, ".entries") : join(nataDir, "deps", ".entries");
  mkdirSync(entryDir, { recursive: true });
  const base = join(entryDir, spec.replace(/[^\w.-]/g, "_"));
  const probe = base + ".probe.js";
  const wrapper = base + ".js";

  try {
    // A client component inside a package is referenced by its file (`next-intl/dist/.../X.js`), which the
    // package's `exports` may not expose: that file is the entry then
    const direct = packageFile(spec, resolveDir);

    // The shared bundle's name depends only on the package's exports (siblings) and on whether it is
    // per-file, not on the probe below: a bundle another project (or an earlier session) already
    // built is linked without running Bun.build at all
    if (input.sharedFile) {
      const siblings = packageEntries(spec, resolveDir, nodeEnv);
      const perFile = direct !== null ? perFilePackage(spec, direct, resolveDir) : null;
      const candidates = [
        perFile ? sharedBundleFile(input.sharedFile.replace(/\.js$/, "~files.js"), siblings) : null,
        sharedBundleFile(input.sharedFile, siblings),
        input.sharedFile,
      ];
      const hit = candidates.find((file): file is string => !!file && existsSync(file));
      if (hit) {
        linkBundle(hit, outFile);
        return { bytes: statSync(hit).size, shared: true };
      }
    }

    const resolved = (await resolveForBrowser(spec, probe, nodeEnv)) ?? direct;
    const esm = resolved !== null && isEsmModule(resolved);
    const target = resolved !== null && resolved === direct ? direct : spec;
    const siblings = esm ? packageEntries(spec, resolveDir, nodeEnv) : new Map<string, string>();
    const perFile = esm && resolved === direct && direct !== null ? perFilePackage(spec, direct, resolveDir) : null;

    // Another project already built this exact bundle: link to it (a per-file build differs from one
    // that inlines the package's other files)
    const sharedName = input.sharedFile && perFile ? input.sharedFile.replace(/\.js$/, "~files.js") : input.sharedFile;
    const shared = sharedName ? sharedBundleFile(sharedName, siblings) : null;
    if (shared && existsSync(shared)) {
      linkBundle(shared, outFile);
      return { bytes: statSync(shared).size, format: esm ? "esm" : "cjs", shared: true };
    }

    let names: string[] = [];
    if (!esm) {
      try {
        const mod = await import(target === spec ? Bun.resolveSync(spec, resolveDir) : target);
        names = Object.keys(mod).filter((n) => n !== "default" && IDENTIFIER.test(n));
      } catch {
        // Browser-only packages may throw on the server; read their exports from the source instead
      }
      if (names.length === 0 && resolved) names = cjsExportNames(resolved, nodeEnv).filter((n) => IDENTIFIER.test(n));
      const literal = JSON.stringify(target);
      writeFileSync(
        wrapper,
        `import * as __m from ${literal};\nexport * from ${literal};\n` +
          `export default (__m.default !== undefined ? __m.default : __m);\n` +
          names.map((n) => `export const ${n} = __m.${n};`).join("\n") + "\n",
      );
    }
    const entry = esm ? resolved! : wrapper;
    const entryFile = esm ? realpathSync(resolved!) : "";

    const build = { spec, entry, esm, wrapper, nodeEnv, siblings, entryFile, perFile };
    // Rolldown's sibling plugin only knows listed files: a per-file package goes through Bun.build
    const code = input.rolldown && !perFile ? await buildWithRolldown(input.rolldown, build) : await buildWithBun(build);
    if (shared) {
      // Written under a temporary name and renamed, so a concurrent reader never sees half a file
      mkdirSync(dirname(shared), { recursive: true });
      const temp = `${shared}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, code);
      renameSync(temp, shared);
      linkBundle(shared, outFile);
    } else {
      mkdirSync(join(outFile, ".."), { recursive: true });
      writeFileSync(outFile, code);
    }
    return { bytes: code.length, format: esm ? "esm" : "cjs", exports: names.length, bundler: input.rolldown ? "rolldown" : "bun" };
  } finally {
    for (const file of [probe, wrapper]) {
      try { unlinkSync(file); } catch {}
    }
  }
}

/**
 * The machine-wide file of a bundle. A bundle that imports files of its package as other specifiers
 * (siblings) depends on the project when those come from wildcard exports (konva's `./lib/*` is shared
 * only where react-konva is installed), so the sibling set is part of its name
 */
export function sharedBundleFile(sharedFile: string, siblings: ReadonlyMap<string, string>): string {
  if (siblings.size === 0) return sharedFile;
  const specs = [...siblings.values()].sort().join("\n");
  const fingerprint = new Bun.CryptoHasher("sha256").update(specs).digest("hex").slice(0, 12);
  return sharedFile.replace(/\.js$/, `~${fingerprint}.js`);
}

/** The project's copy of a shared bundle: a hard link (no extra disk space), or a copy across volumes */
function linkBundle(shared: string, outFile: string) {
  mkdirSync(dirname(outFile), { recursive: true });
  try { unlinkSync(outFile); } catch {}
  try {
    linkSync(shared, outFile);
  } catch {
    copyFileSync(shared, outFile);
  }
}

interface BuildInput {
  spec: string;
  entry: string;
  esm: boolean;
  wrapper: string;
  nodeEnv: string;
  /** Files of the package exposed as other specifiers (see packageEntries) */
  siblings: ReadonlyMap<string, string>;
  entryFile: string;
  /** Every file of this package is its own module (see perFilePackage) */
  perFile?: { name: string; dir: string } | null;
}

/**
 * Rolldown keeps the id a plugin gives an external import, so bare imports and sibling files point at
 * `/_nata/deps/` directly, with no rewrite of the output afterwards.
 */
async function buildWithRolldown(modulePath: string, b: BuildInput): Promise<string> {
  const { rolldown } = await import(modulePath);
  const bundle = await rolldown({
    input: b.entry,
    platform: "browser",
    // An import nothing resolves is an error (Rolldown would leave it external), other warnings are noise
    onLog(level: string, log: { code?: string; message: string }) {
      if (log.code === "UNRESOLVED_IMPORT") throw new Error(log.message);
    },
    resolve: { conditionNames: ["browser", "import", "module", b.nodeEnv === "production" ? "production" : "development", "default"] },
    transform: { define: { "process.env.NODE_ENV": JSON.stringify(b.nodeEnv) } },
    plugins: [
      {
        name: "nata-external-deps",
        // Filters run in Rust: only these ids cross into JavaScript (lucide-react has ~4,700 imports)
        resolveId: {
          filter: { id: /^(?:[^./\0]|\/_nata\/deps\/)/ },
          handler(id: string, importer: string | undefined, opts: { kind: string }) {
            // Already pointing at the dev server (emitted by the require shim below)
            if (id.startsWith("/_nata/deps/")) return { id, external: "absolute" };
            if (!importer || id.startsWith("node:") || isFilePath(id)) return null;
            // `#name` is the package's own subpath import (package.json `imports`): part of the package
            if (id.startsWith("#")) return null;
            // The CommonJS wrapper bundles the package itself; everything else is another dependency
            if (!b.esm && importer === b.wrapper) return null;
            // `require("react")` must stay a plain variable (CommonJS code may reassign it), so requires
            // go through a CommonJS shim that Rolldown wraps in `__commonJSMin`
            if (opts.kind === "require-call") return { id: "\0nata-require:" + id };
            return { id: "/_nata/deps/" + id, external: "absolute" };
          },
        },
        load: {
          filter: { id: /^\0nata-require:/ },
          handler(id: string) {
            return requireShim("/_nata/deps/" + id.slice("\0nata-require:".length));
          },
        },
      },
      ...siblingPlugin(b),
    ],
  });
  try {
    const { output } = await bundle.generate({ format: "esm", codeSplitting: false, minify: b.nodeEnv === "production" });
    return output[0].code;
  } finally {
    await bundle.close();
  }
}

/**
 * Relative imports of a file the package also exports as another specifier, for Rolldown. Only ids
 * ending in one of those files' names reach JavaScript, and they are resolved synchronously.
 */
function siblingPlugin(b: BuildInput) {
  const files = [...b.siblings.keys()].filter((file) => file !== b.entryFile && b.siblings.get(file) !== b.spec);
  if (files.length === 0) return [];
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `./react.js` or `./react` for `.../react.js`
  const names = [...new Set(files.map((file) => basename(file).replace(/\.[mc]?js$/, "")))].map(escape);
  const filter = new RegExp(`^\\.\\.?/(?:.*/)?(?:${names.join("|")})(?:\\.[mc]?js)?$`);
  return [
    {
      name: "nata-sibling-entries",
      resolveId: {
        filter: { id: filter },
        handler(id: string, importer: string | undefined, opts: { kind: string }) {
          if (!importer || opts.kind === "require-call") return null;
          const base = join(dirname(importer), id);
          for (const candidate of [base, base + ".js", base + ".mjs", base + ".cjs"]) {
            let file: string;
            try {
              if (!statSync(candidate).isFile()) continue;
              file = realpathSync(candidate);
            } catch {
              continue;
            }
            const sibling = files.includes(file) ? b.siblings.get(file) : undefined;
            return sibling ? { id: "/_nata/deps/" + sibling, external: "absolute" } : null;
          }
          return null;
        },
      },
    },
  ];
}

async function buildWithBun(b: BuildInput): Promise<string> {
  const { spec, entry, esm, wrapper, nodeEnv, siblings, entryFile, perFile } = b;
  const siblingImports = new Map<string, string>();
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    // Whitespace is kept so emitted import statements start at line beginnings (see BARE_STATIC_IMPORT)
    minify: { syntax: true, identifiers: true, whitespace: false },
    define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) },
    conditions: envConditions(nodeEnv),
    plugins: [
      {
        name: "nata-external-deps",
        setup(build) {
          // Already pointing at the dev server (emitted by the require shim below)
          build.onResolve({ filter: /^\/_nata\/deps\// }, (args) => ({ path: args.path, external: true }));
          // A relative import of a file the package also exports as another specifier. Bun keeps an
          // external's original text, so the specifier is rewritten after the build (see
          // rewriteSiblingImports); one that would mean a second file goes through a re-export of it
          build.onResolve({ filter: /^\.\.?\// }, (args) => {
            if ((siblings.size === 0 && !perFile) || args.kind === "require-call") return undefined;
            let file: string;
            try {
              file = realpathSync(Bun.resolveSync(args.path, dirname(args.importer)));
            } catch {
              return undefined;
            }
            const sibling =
              siblings.get(file) ??
              (perFile && file.startsWith(perFile.dir + sep) ? perFile.name + "/" + relative(perFile.dir, file).split(sep).join("/") : undefined);
            if (!sibling || sibling === spec || file === entryFile) return undefined;
            // Bun drops `export * from` an external inside a bundled file: it re-exports a namespace
            // variable it never imports (`ReferenceError: Can't find variable: Wr`). Such a re-export
            // goes through a module that names each export (handled correctly) instead
            if (reexportsAll(args.importer, args.path) && realpathSync(args.importer) !== entryFile) {
              return { path: JSON.stringify([sibling, file]), namespace: "nata-sibling" };
            }
            const taken = siblingImports.get(args.path);
            if (taken !== undefined && taken !== sibling) return { path: JSON.stringify([sibling, file]), namespace: "nata-sibling" };
            siblingImports.set(args.path, sibling);
            return { path: args.path, external: true };
          });
          build.onLoad({ filter: /.*/, namespace: "nata-sibling" }, (args) => {
            const [sibling, file] = JSON.parse(args.path);
            const url = JSON.stringify("/_nata/deps/" + sibling);
            // Named one by one: Bun loses `export * from` an external in any file but the entry
            const names = esmExportNames(file);
            if (names === null) {
              const { exports } = new Bun.Transpiler({ loader: "jsx" }).scan(readFileSync(file, "utf-8"));
              return {
                contents: `export * from ${url};\n` + (exports.includes("default") ? `export { default } from ${url};\n` : ""),
                loader: "js",
              };
            }
            return { contents: names.size ? `export { ${[...names].join(", ")} } from ${url};\n` : `import ${url};\n`, loader: "js" };
          });
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.path.startsWith("node:") || isFilePath(args.path)) return undefined;
            // `#name` is the package's own subpath import (package.json `imports`): part of the package
            if (args.path.startsWith("#")) return undefined;
            // The CommonJS wrapper bundles the package itself; everything else is another dependency
            if (!esm && args.importer === wrapper) return undefined;
            // `require("react")` must stay a plain variable: Bun turns a require of an external into
            // `import * as X` (a constant binding), and CommonJS code may reassign it (React's dev
            // jsx-runtime does `React = {...}`). Route requires through a CommonJS shim instead: Bun
            // wraps it in `__commonJS`, so the caller gets the exports in an ordinary variable.
            // Bun reports these as "import-statement", so look at the importer's source
            if (args.kind === "require-call" || requiresSpecifier(args.importer, args.path)) {
              return { path: args.path, namespace: "nata-require" };
            }
            return { path: args.path, external: true };
          });
          build.onLoad({ filter: /.*/, namespace: "nata-require" }, (args) => ({
            contents: requireShim("/_nata/deps/" + args.path),
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!result.success) {
    throw new Error(result.logs.map((l) => String(l.message || l)).join("\n"));
  }
  const code = rewriteBareImports(rewriteSiblingImports(await result.outputs[0].text(), siblingImports));
  // Production builds: whitespace goes too, once imports are rewritten (the rewrite needs lines)
  return nodeEnv === "production" ? new Bun.Transpiler({ loader: "js", minifyWhitespace: true }).transformSync(code) : code;
}

/** Bun.build throws an AggregateError ("Bundle failed") whose `errors` hold the actual messages */
function describeError(error: any): string {
  const inner = Array.isArray(error?.errors) ? error.errors.map((e: any) => String(e?.message ?? e)).join("\n") : "";
  return inner || String(error?.stack || error);
}

/**
 * Long-lived bundler process (see deps.rs): one JSON request per stdin line, `{ id, input }`, answered
 * by one line on stdout, `{ id, ok, result | error }`. Requests run concurrently, and Bun (or Rolldown,
 * whose native module takes ~30ms to load) starts once instead of once per package. The process exits
 * after `idleMs` without work, so the bundlers' memory is not kept for the whole `com dev` session.
 */
export async function serveBundler(options: { idleMs?: number; concurrency?: number } = {}) {
  const idleMs = options.idleMs ?? 30_000;
  // Bundles at a time (the rest wait their turn): each holds a bundler's memory while it runs. The
  // browser's requests (`priority`) go before prefetches (deps.rs) in the queue.
  const concurrency = Math.max(1, options.concurrency ?? Infinity);
  const queue: { start: () => void; priority: boolean }[] = [];
  let active = 0;
  /** Gives a free slot to the next waiting bundle (a browser request first); the slot is taken here */
  const next = () => {
    if (active >= concurrency || !queue.length) return;
    const i = queue.findIndex((q) => q.priority);
    const job = i >= 0 ? queue.splice(i, 1)[0] : queue.shift()!;
    active++;
    job.start();
  };
  type Input = Parameters<typeof bundleDependency>[0] & { priority?: boolean };
  // The same package asked twice while it bundles (by the browser and a prefetch): one bundle, both
  // answered; the browser's request moves a queued prefetch to the front
  const inFlight = new Map<string, { job: ReturnType<typeof bundleDependency>; waiting: { priority: boolean } | null }>();
  const bundleOnce = (input: Input) => {
    const { priority = false, ...rest } = input;
    const key = JSON.stringify(rest);
    const known = inFlight.get(key);
    if (known) {
      if (priority && known.waiting) known.waiting.priority = true;
      return known.job;
    }
    const entry: { job: ReturnType<typeof bundleDependency>; waiting: { start: () => void; priority: boolean } | null } = {
      job: null!,
      waiting: null,
    };
    entry.job = (async () => {
      if (active < concurrency) active++;
      else {
        // `next` takes the slot for it
        await new Promise<void>((start) => {
          entry.waiting = { start, priority };
          queue.push(entry.waiting);
        });
      }
      entry.waiting = null;
      try {
        return await bundleDependency(rest);
      } finally {
        active--;
        next();
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, entry);
    return entry.job;
  };
  // stdout carries replies only
  const write = (line: string) => process.stdout.write(line + "\n");
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);
  let running = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = () => {
    clearTimeout(idleTimer);
    if (running === 0) idleTimer = setTimeout(() => process.exit(0), idleMs);
  };
  armIdle();
  let buffered = "";
  for await (const chunk of process.stdin) {
    buffered += chunk.toString();
    let newline: number;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      let request: { id: number; input: Input };
      try {
        request = JSON.parse(line);
      } catch {
        continue;
      }
      if (running++ === 0) shareEntries(true);
      clearTimeout(idleTimer);
      bundleOnce(request.input)
        .then((result) => write(JSON.stringify({ id: request.id, ok: true, result })))
        .catch((error) => write(JSON.stringify({ id: request.id, ok: false, error: describeError(error) })))
        .finally(() => {
          if (--running === 0) shareEntries(false);
          armIdle();
        });
    }
  }
  // The engine closed stdin: finish what is running, then exit
  const wait = () => (running === 0 ? process.exit(0) : setTimeout(wait, 50));
  wait();
}
