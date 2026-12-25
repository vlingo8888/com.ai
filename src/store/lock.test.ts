import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { withProjectLock } from "./lock";

const project = () => mkdtempSync(join(tmpdir(), "lock-"));

test("processes take turns: no update of package.json is lost", async () => {
  const dir = project();
  try {
    writeFileSync(join(dir, "n.json"), "[]");
    const script = `import { withProjectLock } from ${JSON.stringify(join(import.meta.dir, "lock.ts"))}; import { readFileSync, writeFileSync } from "fs";
      const f = ${JSON.stringify(join(dir, "n.json"))};
      const add = (n) => withProjectLock(${JSON.stringify(dir)}, async () => { const list = JSON.parse(readFileSync(f, "utf-8")); await Bun.sleep(20); writeFileSync(f, JSON.stringify([...list, n])); });
      await Promise.all([add(process.argv.at(-1) + "a"), add(process.argv.at(-1) + "b")]);`;
    const procs = [1, 2, 3, 4, 5].map((n) => Bun.spawn([process.execPath, "-e", script, String(n)], { stderr: "inherit" }));
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0]);
    expect(JSON.parse(readFileSync(join(dir, "n.json"), "utf-8")).length).toBe(10);
    expect(existsSync(join(dir, ".nata/install.lock"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a lock left by a crash does not block, and an error releases it", async () => {
  const dir = project();
  try {
    mkdirSync(join(dir, ".nata"));
    const lock = join(dir, ".nata/install.lock");
    const dead = Bun.spawnSync([process.execPath, "-e", "console.log(process.pid)"]).stdout.toString().trim();
    writeFileSync(lock, dead);
    expect(await withProjectLock(dir, async () => 1)).toBe(1);
    // Its pid now belongs to another program, but nobody touched the lock for minutes
    writeFileSync(lock, String(process.ppid));
    utimesSync(lock, new Date(Date.now() - 300_000), new Date(Date.now() - 300_000));
    expect(await withProjectLock(dir, async () => 2)).toBe(2);
    await expect(withProjectLock(dir, async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(existsSync(lock)).toBe(false);
    expect(await withProjectLock(dir, async () => 3)).toBe(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
