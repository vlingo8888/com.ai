/**
 * `NEXT_PUBLIC_*` values for the published pages. `com dev` writes them into browser code from the project's
 * `.env*` files; those files never leave this machine, so a publish has to send the values itself.
 *
 * Everything returned here becomes public. Only names starting with `NEXT_PUBLIC_` are ever read out: a value
 * built from another variable (`$DB_PASSWORD`) is left out rather than expanded.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";

/** First file defining a name wins, as in Next.js for production; an address of this computer gives way to a live one */
const FILES = [".env.production.local", ".env.local", ".env.production", ".env"];
const NAME = /^NEXT_PUBLIC_[A-Z0-9_]+$/;
/** The value only works on this computer */
const LOCAL = /(^|[^\w.-])(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?![\w-]|\.[a-z])/i;

/** Same rules as the engine (compiler-rs/src/env.rs); a raw single-quoted value is never expanded */
function parse(content: string): Array<{ name: string; value: string; literal: boolean }> {
  const out: Array<{ name: string; value: string; literal: boolean }> = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(/^export /, "");
    const eq = line.indexOf("=");
    if (eq <= 0 || line.startsWith("#")) continue;
    const name = line.slice(0, eq).trim();
    const rest = line.slice(eq + 1).trimStart();
    const quote = /^["'`]/.exec(rest)?.[0];
    if (!quote) {
      out.push({ name, value: rest.split(" #")[0].trim(), literal: false });
      continue;
    }
    let text = rest.slice(1);
    while (!text.includes(quote) && i + 1 < lines.length) text += `\n${lines[++i]}`;
    const inner = text.split(quote)[0];
    out.push({ name, value: quote === '"' ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : inner, literal: quote === "'" });
  }
  return out;
}

export interface PublicEnv {
  values: Record<string, string>;
  /** Names left out, with why: only for warnings, never the value */
  skipped: Array<{ name: string; reason: "local" | "refers" }>;
}

export function readPublicEnv(projectDir: string): PublicEnv {
  const raw = new Map<string, Array<{ value: string; literal: boolean }>>();
  for (const file of FILES) {
    const path = join(projectDir, file);
    if (!existsSync(path)) continue;
    for (const { name, value, literal } of parse(readFileSync(path, "utf-8"))) {
      if (NAME.test(name)) raw.set(name, [...(raw.get(name) ?? []), { value, literal }]);
    }
  }
  const resolve = (name: string, depth = 0): string | null => {
    const texts = (raw.get(name) ?? []).map(({ value, literal }) => (literal ? value : expand(value, depth)));
    const first = texts[0] ?? null;
    return first !== null && LOCAL.test(first) ? texts.find((text) => text && !LOCAL.test(text)) ?? first : first;
  };
  const expand = (value: string, depth: number): string | null => {
    let ok = true;
    const text = value.replace(/\\?\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (whole, braced, plain) => {
      if (whole.startsWith("\\")) return whole.slice(1);
      const inner = depth < 5 ? resolve(braced ?? plain, depth + 1) : null;
      if (inner === null) ok = false;
      return inner ?? "";
    });
    // What is left of "${" is a form not understood here (`${X:-default}`): do not publish half a value
    return ok && !/(^|[^\\])\$\{/.test(text) ? text : null;
  };
  const env: PublicEnv = { values: {}, skipped: [] };
  for (const name of [...raw.keys()].sort((a, b) => a.localeCompare(b))) {
    const text = resolve(name);
    if (text === null) env.skipped.push({ name, reason: "refers" });
    else if (LOCAL.test(text)) env.skipped.push({ name, reason: "local" });
    else if (text !== "") env.values[name] = text;
  }
  return env;
}
