import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CompileError, pushAsCommit, scanForCommit, sha256 } from "./commit-sync";
import { isIgnoredDir } from "./save";
import { STUDIO_PREFIX } from "../core/studio";

test("scanForCommit keeps images, skips secrets, caches and big files", () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-scan-"));
  try {
    mkdirSync(join(dir, "app"));
    mkdirSync(join(dir, "public"));
    mkdirSync(join(dir, "node_modules/x"), { recursive: true });
    mkdirSync(join(dir, "packages/a/node_modules/y"), { recursive: true });
    writeFileSync(join(dir, "packages/a/node_modules/y/i.js"), "y");
    writeFileSync(join(dir, "app/page.tsx"), "export default 1");
    writeFileSync(join(dir, "public/logo.png"), Buffer.from([0x89, 0x50, 0, 1]));
    writeFileSync(join(dir, ".env"), "SECRET=1");
    writeFileSync(join(dir, "node_modules/x/i.js"), "x");
    writeFileSync(join(dir, "data.db"), "db");
    writeFileSync(join(dir, "public/big.mp4"), Buffer.alloc(5 * 1024 * 1024 + 1));
    const skipped: string[] = [];
    const files = scanForCommit(dir, skipped);
    expect(files.map((f) => f.path)).toEqual(["app/page.tsx", "public/logo.png"]);
    expect(files[0].text).toBe("export default 1");
    expect(files[1].text).toBeUndefined();
    expect(skipped).toEqual(["public/big.mp4"]);
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    // The save before a publish: code and public/
    writeFileSync(join(dir, "app/icon.png"), Buffer.from([0x89, 0x50, 0, 1]));
    expect(scanForCommit(dir, [], true).map((f) => f.path)).toEqual(["app/page.tsx", "public/logo.png"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Studio events (`::com-studio::{json}`) printed while `fn` runs with COM_STUDIO=1 */
async function studioEvents(fn: () => Promise<unknown>): Promise<any[]> {
  const events: any[] = [];
  const log = console.log;
  const prev = process.env.COM_STUDIO;
  process.env.COM_STUDIO = "1";
  console.log = (line: unknown) => {
    if (typeof line === "string" && line.startsWith(STUDIO_PREFIX)) events.push(JSON.parse(line.slice(STUDIO_PREFIX.length)));
  };
  try {
    await fn().catch(() => {});
  } finally {
    console.log = log;
    if (prev === undefined) delete process.env.COM_STUDIO;
    else process.env.COM_STUDIO = prev;
  }
  return events;
}

const fakeClient = (puts: string[]) =>
  ({
    prepareCommit: async (_id: number, files: Array<{ hash: string }>) => files.map((f) => f.hash),
    putBlob: async (_id: number, hash: string) => void puts.push(hash),
    createCommit: async () => ({ commit: "c1" }),
  }) as any;

test("pushAsCommit reports save progress up to 100%", async () => {
  const puts: string[] = [];
  const local = [
    { path: "public/a.png", data: new Uint8Array(1000) },
    { path: "public/b.png", data: new Uint8Array(3000).fill(1) },
  ];
  const events = await studioEvents(() => pushAsCommit(fakeClient(puts), 1, local, [], { head: { id: null, files: [] } as any }));
  const percents = events.filter((e) => e.type === "save-progress").map((e) => e.percent);
  expect(puts.length).toBe(2);
  expect(percents[0]).toBe(5);
  expect(percents.at(-1)).toBe(100);
  expect(percents).toContain(90);
  expect([...percents].sort((a, b) => a - b)).toEqual(percents);
});

test("pushAsCommit refuses a project over 10 MB and names the biggest files", async () => {
  const puts: string[] = [];
  const local = [
    { path: "public/v1.mp4", data: new Uint8Array(4 * 1024 * 1024) },
    { path: "public/v2.mp4", data: new Uint8Array(4 * 1024 * 1024).fill(1) },
    { path: "public/v3.mp4", data: new Uint8Array(3 * 1024 * 1024).fill(2) },
  ];
  let error = "";
  const events = await studioEvents(() =>
    pushAsCommit(fakeClient(puts), 1, local, [], { head: { id: null, files: [] } as any }).catch((e) => {
      error = String(e);
    })
  );
  const big = events.find((e) => e.type === "save-too-large");
  expect(error).toContain("at most 10 MB");
  expect(puts.length).toBe(0);
  expect(big.limit).toBe(10 * 1024 * 1024);
  expect(big.largest.map((f: any) => f.path)).toEqual(["public/v1.mp4", "public/v2.mp4", "public/v3.mp4"]);
});

test("isIgnoredDir: build output only where tools write it, an app may have a folder of that name", () => {
  for (const dir of ["dist", "build", "target", "node_modules", "packages/a/node_modules", ".next", "android/app/build", "ios/Pods", ".git"]) expect([dir, isIgnoredDir(dir)]).toEqual([dir, true]);
  for (const dir of ["app/build", "app/target", "components/dist", "modules/build", "public/build", "android/app", "app"]) expect([dir, isIgnoredDir(dir)]).toEqual([dir, false]);
});

const code = (path: string, text: string) => ({ path, data: new TextEncoder().encode(text), text });
const BROKEN = "export async function f() { return [1, 2; }";

test("before a publish, server code that does not compile stops the save", async () => {
  const puts: string[] = [];
  const local = [code("modules/o/index.ts", BROKEN), code("app/page.tsx", "export default () => null")];
  let error: any;
  await pushAsCommit(fakeClient(puts), 1, local, [], { head: { id: null, files: [] } as any, forPublish: true }).catch((e) => (error = e));
  expect(error).toBeInstanceOf(CompileError);
  expect(error.message).toMatch(/^Build failed:\nmodules\/o\/index\.ts:1:\d+: /);
  expect(error.files.map((f: any) => f.path)).toEqual(["modules/o/index.ts"]);
  expect(puts.length).toBe(0);
  // A plain save keeps it: the user must not lose work
  const saved = await pushAsCommit(fakeClient(puts), 1, local, [], { head: { id: null, files: [] } as any });
  expect(saved!.failedEs5.map((f) => f.path)).toEqual(["modules/o/index.ts"]);
  expect(puts.length).toBe(2);
});

test("before a publish, broken files the server never runs do not stop it", async () => {
  const local = [code("app/old.tsx", BROKEN), code("modules/o/index.ts", "export async function f() { return 1; }")];
  const saved = await pushAsCommit(fakeClient([]), 1, local, [], { head: { id: null, files: [] } as any, forPublish: true });
  expect(saved!.failedEs5.map((f) => f.path)).toEqual(["app/old.tsx"]);
});

test("before a publish, too many images are left out of the save instead of stopping it", async () => {
  const local = [
    code("app/page.tsx", "export default () => null"),
    { path: "public/v1.mp4", data: new Uint8Array(5 * 1024 * 1024) },
    { path: "public/v2.mp4", data: new Uint8Array(4 * 1024 * 1024).fill(1) },
    { path: "public/v3.mp4", data: new Uint8Array(3 * 1024 * 1024).fill(2) },
  ];
  const saved = await pushAsCommit(fakeClient([]), 1, local, [], { head: { id: null, files: [] } as any, forPublish: true });
  expect(saved!.leftOut).toEqual(["public/v1.mp4"]);
  expect(saved!.totalBytes).toBeLessThan(10 * 1024 * 1024);
});
