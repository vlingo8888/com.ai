import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildBunTestArgs, testCommand } from "../src/commands/test";

describe("Com Test Command - Argument Builder", () => {
  it("generates default bun test arguments when no options are provided", () => {
    const args = buildBunTestArgs();
    expect(args).toEqual(["test"]);
  });

  it("appends target pattern when specified", () => {
    const args = buildBunTestArgs("modules/news");
    expect(args).toEqual(["test", "modules/news"]);
  });

  it("trims whitespace from pattern", () => {
    const args = buildBunTestArgs("   features/payroll   ");
    expect(args).toEqual(["test", "features/payroll"]);
  });

  it("adds --watch flag when watch option is enabled", () => {
    const args = buildBunTestArgs(undefined, { watch: true });
    expect(args).toEqual(["test", "--watch"]);
  });

  it("adds --coverage flag when coverage option is enabled", () => {
    const args = buildBunTestArgs(undefined, { coverage: true });
    expect(args).toEqual(["test", "--coverage"]);
  });

  it("adds --bail flag when bail option is enabled", () => {
    const args = buildBunTestArgs(undefined, { bail: true });
    expect(args).toEqual(["test", "--bail"]);
  });

  it("adds --test-name-pattern with regex/string when filter option is enabled", () => {
    const args = buildBunTestArgs(undefined, { filter: "Database Schema" });
    expect(args).toEqual(["test", "--test-name-pattern", "Database Schema"]);
  });

  it("adds --timeout with millisecond value", () => {
    const args = buildBunTestArgs(undefined, { timeout: 10000 });
    expect(args).toEqual(["test", "--timeout", "10000"]);
  });

  it("adds snapshot, only, todo, json, and env flags correctly", () => {
    const args = buildBunTestArgs("app/api", {
      updateSnapshots: true,
      only: true,
      todo: true,
      json: true,
      env: ".env.test",
    });

    expect(args).toContain("app/api");
    expect(args).toContain("--update-snapshots");
    expect(args).toContain("--only");
    expect(args).toContain("--todo");
    expect(args).toContain("--json");
    expect(args).toContain("--env-file");
    expect(args).toContain(".env.test");
  });

  it("builds combined arguments in correct order with pattern and multiple flags", () => {
    const args = buildBunTestArgs("db.test.ts", {
      watch: true,
      bail: true,
      filter: "Kysely",
      timeout: 5000,
    });

    expect(args).toEqual([
      "test",
      "db.test.ts",
      "--test-name-pattern",
      "Kysely",
      "--watch",
      "--bail",
      "--timeout",
      "5000",
    ]);
  });
});

describe("Com Test Command - CLI Execution", () => {
  it("successfully executes a fast targeted test run with zero exit code", async () => {
    // Run scanner test specifically via testCommand in JSON/quiet mode
    const exitCode = await testCommand(["tests/scanner.test.ts"], {
      json: true,
      bail: true,
    });

    expect(exitCode).toBe(0);
  });
});

describe("Com Test Command - next to a running preview", () => {
  it("leaves the runtime of the preview alone and still gives tests theirs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "com-test-runtime-"));
    const write = (path: string, text: string) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    try {
      write("tsconfig.json", `{ // comment
        "compilerOptions": { "baseUrl": ".", "paths": { "core": ["./.nata/core.ts"], "next/headers": ["./.nata/headers.ts"], "@/*": ["./*"], "#lib/*": ["./lib/*"], } } }`);
      write(".nata/core.ts", "export const engine = 1;");
      write(".nata/headers.ts", "export const engine = 1;");
      write(".nata/next/headers.ts", "export const engine = 1;");
      write("lib/v.ts", "export const v = 5;");
      write("modules/a/index.ts", 'import { cookies } from "next/headers"; import { db } from "core"; import { v } from "#lib/v"; export async function f() { (await cookies()).set("s", "1"); return [typeof db, v, (await cookies()).get("s")?.value]; }');
      write("modules/a/a.test.ts", 'import { expect, test } from "bun:test"; import { f } from "@/modules/a"; test("f", async () => { const [db, v, s] = await f(); expect(db).not.toBe("undefined"); expect(v).toBe(5); expect(s).toBe("1"); });');
      mkdirSync(join(dir, "node_modules"));
      symlinkSync(join(import.meta.dir, "../node_modules/kysely"), join(dir, "node_modules/kysely"));
      expect(await testCommand([], { json: true, dir } as any)).toBe(0);
      expect(readFileSync(join(dir, ".nata/core.ts"), "utf-8")).toBe("export const engine = 1;");
      expect(readFileSync(join(dir, ".nata/headers.ts"), "utf-8")).toBe("export const engine = 1;");
      expect(existsSync(join(dir, ".nata/test/tsconfig.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
