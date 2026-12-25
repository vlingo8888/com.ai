/**
 * What runs on the server of a published app: `modules/`, `functions/` and `app/api/` routes, with the files
 * they import. The static build never compiles these files (pages get stubs that call them), so what is wrong
 * in them has to be found here, before a publish.
 */
import { posix } from "path";
import { BUILT_IN_MODULES } from "../package-manager/constants";

export interface SourceFile {
  path: string;
  content: string;
}

/**
 * Packages the server provides to a published app: `LIBRARIES` in the backend's
 * `packages/vm/scripts/build-ses-libraries.ts` and the host modules in the worker's `ses/safe-modules.ts`.
 * Any other package is refused there. Keep in step with AGENTS.md (`templates/ai_guidelines.ts`).
 */
export const SERVER_PACKAGES = [
  "zod", "kysely", "axios", "lodash", "dayjs", "date-fns", "moment", "uuid", "qs", "query-string", "pako", "xlsx", "exceljs",
  "jsonwebtoken", "bcrypt", "bcryptjs", "openai", "@anthropic-ai/sdk", "@google/genai",
];
const SERVER_BUILT_INS = new Set(["crypto", "buffer", "path", "url", "util", "async_hooks"]);
// React: helpers next to a hook import it without using it on the server
const FRAMEWORK = new Set(["core", "@workbeast/ssr", "next/headers", "next/cache", "next/server", "next-auth", "next-auth/providers/credentials", "react", "react/jsx-runtime"]);

const CODE = /\.(tsx?|jsx?|mjs)$/;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];
const TEST = /\.(test|spec)\.[jt]sx?$|(^|\/)(__tests__|tests)\//;
const SERVER_FOLDER = /^(modules|functions|app\/api)\//;
const ENTRY = /^functions\/|^modules\/(.*\/)?index\.[jt]sx?$|^app\/api\/(.*\/)?route\.[jt]sx?$/;
const USE_SERVER = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use server["']/;

const clean = (path: string) => path.replace(/^\.?\//, "");

/** Value imports of a file (`import type` left out) */
function importsOf(content: string): string[] {
  const code = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  const re = /\b(?:import|export)\s+(type\s+)?([\w$*{}\s,]*?)\s*from\s*["']([^"'\n]+)["']|\bimport\s*["']([^"'\n]+)["']|\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const m of code.matchAll(re)) {
    const named = /^\{([^}]*)\}$/.exec(m[2]?.trim() ?? "");
    const names = named?.[1].split(",").map((s) => s.trim()).filter(Boolean);
    if (m[1] || (names?.length && names.every((s) => /^type\s/.test(s)))) continue;
    found.push(m[3] ?? m[4] ?? m[5]);
  }
  return found;
}

/** Server files and everything they import: path → its package imports */
function serverGraph(files: SourceFile[]): Map<string, string[]> {
  const sources = new Map(files.map((f) => [clean(f.path), f.content]));
  const resolve = (spec: string, importer: string) => {
    // Not relative and no alias: a path from the root ("modules/users"), else a package
    const base = /^[@~]\//.test(spec) ? spec.slice(2) : spec.startsWith(".") ? posix.join(posix.dirname(importer), spec) : spec;
    return [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)].find((p) => sources.has(p));
  };
  const graph = new Map<string, string[]>();
  const visit = (path: string) => {
    if (graph.has(path) || !CODE.test(path)) return;
    const packages: string[] = [];
    graph.set(path, packages);
    for (const spec of importsOf(sources.get(path)!)) {
      const target = resolve(spec, path);
      if (target) visit(target);
      else if (/^@?[a-z\d][\w.:/@-]*$/i.test(spec)) packages.push(spec);
    }
  };
  for (const [path, content] of sources) {
    if (TEST.test(path) || !SERVER_FOLDER.test(path)) continue;
    if (ENTRY.test(path) || USE_SERVER.test(content) || /\bfrom\s*["']core["']/.test(content)) visit(path);
  }
  return graph;
}

/** Of the files that did not compile, those a published app would run on the server */
export function brokenServerFiles<T extends { path: string }>(failed: T[], files: SourceFile[]): T[] {
  if (failed.length === 0) return [];
  const graph = serverGraph(files);
  return failed.filter((f) => {
    const path = clean(f.path);
    return graph.has(path) || (SERVER_FOLDER.test(path) && !TEST.test(path));
  });
}

/** Packages server code uses that a published app cannot load, with the files importing them */
export function unavailablePackages(files: SourceFile[]): Array<{ name: string; files: string[] }> {
  const found = new Map<string, string[]>();
  for (const [path, specs] of serverGraph(files)) {
    // A component next to server code is only rendered in the browser
    if (/\.[jt]sx$/.test(path)) continue;
    for (const spec of specs) {
      const bare = spec.replace(/^node:/, "");
      const name = bare.startsWith("@") ? bare.split("/").slice(0, 2).join("/") : bare.split("/")[0];
      const builtIn = spec.startsWith("node:") || BUILT_IN_MODULES.has(bare);
      if (FRAMEWORK.has(spec) || (builtIn ? SERVER_BUILT_INS.has(bare) : SERVER_PACKAGES.includes(name))) continue;
      const users = found.get(name) ?? [];
      if (!users.includes(path)) users.push(path);
      found.set(name, users);
    }
  }
  return [...found].map(([name, users]) => ({ name, files: users.sort() })).sort((a, b) => a.name.localeCompare(b.name));
}
