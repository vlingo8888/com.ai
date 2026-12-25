import { afterAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "crypto";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NataApiClient } from "../core/api";
import { readPublishState, recordPublicSave, writePublishState } from "../core/publish-state";
import { publishStatic } from "./publish";

// A publisher in memory: keeps `public/` as the real one does. Its builder only echoes what it was given
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const live = new Map<string, string>();
let envSeen: any;
let posts = 0;
let unchanged = false;
const builderName = `builder-test-${process.pid}.mjs`;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (req.url.endsWith(".mjs")) return new Response("export const buildApp = async (p, o) => ({ ok: true, files: [], css: '', env: o.publicEnv, missingImports: [] });");
    if (req.method === "GET") return Response.json({ unchanged, files: [], builderUrl: `${new URL(req.url).origin}/${builderName}`, runtimeHash: "x", public: Object.fromEntries(live) });
    posts++;
    const body: any = await req.json();
    envSeen = body.env;
    const next = body.public.map((f: any) => [f.path, f.hash ?? live.get(f.path)]);
    live.clear();
    for (const [path, h] of next) live.set(path, h);
    return Response.json({ ok: true });
  },
});
const client = new NataApiClient(`http://localhost:${server.port}`, "t");
let dir = "";
const put = (path: string, text: string) => writeFileSync(join(dir, path), text);

beforeEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "publish-public-"));
  mkdirSync(join(dir, "public"));
  live.clear();
  posts = 0;
  unchanged = false;
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(process.env.HOME!, ".nata/cache/static-publish/builder", builderName), { force: true });
});

test("files put on the site from another computer stay, with a warning", async () => {
  live.set("/theirs.png", hash("theirs"));
  put("public/mine.png", "mine");
  let warned: string[] = [];
  await publishStatic(client, 7, undefined, dir, (w) => (warned = w.items));
  expect([...live]).toEqual([["/mine.png", hash("mine")], ["/theirs.png", hash("theirs")]]);
  expect(warned.join()).toContain("public/theirs.png");
  // Nothing new: the next publish has nothing to send, but says it again (the only place to take the file off the site)
  unchanged = true;
  warned = [];
  expect(await publishStatic(client, 7, undefined, dir, (w) => (warned = w.items))).toBe(true);
  expect(posts).toBe(1);
  expect(warned.join()).toContain("public/theirs.png");
});

test("a file deleted here leaves the site: after an own publish, or a save", async () => {
  put("public/a.png", "a");
  put("public/b.png", "b");
  await publishStatic(client, 7, undefined, dir);
  unlinkSync(join(dir, "public/a.png"));
  await publishStatic(client, 7, undefined, dir);
  expect([...live.keys()]).toEqual(["/b.png"]);

  live.set("/cloned.png", hash("c"));
  recordPublicSave(dir, 7, ["public/cloned.png", "app/x.tsx"], []);
  await publishStatic(client, 7, undefined, dir);
  expect([...live.keys()]).toEqual(["/b.png"]);
  expect(readPublishState(dir, 7).deletedPublic).toBeUndefined();

  // Noted by COM Studio when a pull deletes a file, with the accents as macOS spells them
  live.set("/Quán.png", hash("q"));
  writePublishState(dir, { ...readPublishState(dir, 7), deletedPublic: ["/Quán.png".normalize("NFD")] });
  await publishStatic(client, 7, undefined, dir);
  expect([...live.keys()]).toEqual(["/b.png"]);

  // What is known about one app says nothing about another
  expect(readPublishState(dir, 8)).toEqual({ viewId: 8 });
});

test("--remove-public takes off the site a file this computer never published", async () => {
  live.set("/customer.jpg", hash("c"));
  live.set("/img/Quán.png", hash("q"));
  live.set("/theirs.png", hash("t"));
  put("public/mine.png", "mine");
  let warned = { items: [] as string[], notes: [] as string[] };
  const publish = (...paths: string[]) => publishStatic(client, 7, undefined, dir, (w) => (warned = w), paths);
  await publish();
  expect(live.has("/customer.jpg")).toBe(true);
  // Same code: taking a file off is a publish of its own. The warning's own spelling ("public/…") works too
  unchanged = true;
  expect(await publish("customer.jpg", "public/img/Quán.png".normalize("NFD"))).toBe(false);
  expect([...live.keys()]).toEqual(["/mine.png", "/theirs.png"]);
  expect(warned.items.join()).toContain("public/theirs.png: kept on the site");
  // A file still in public/ here is never deleted, and a wrong name is reported
  expect(await publish("mine.png", "typo.png")).toBe(true);
  expect(live.has("/mine.png")).toBe(true);
  expect(warned.items.join()).toContain("public/mine.png: still on the site");
  expect(warned.notes.join()).toContain("public/typo.png");
});

test("a new NEXT_PUBLIC_ value publishes again although the code is the same", async () => {
  unchanged = true;
  expect(await publishStatic(client, 7, undefined, dir)).toBe(true);
  writeFileSync(join(dir, ".env"), "NEXT_PUBLIC_SHOP=Moc\nSECRET=s3cr3t");
  expect(await publishStatic(client, 7, undefined, dir)).toBe(false);
  expect(envSeen).toEqual({ NEXT_PUBLIC_SHOP: "Moc" });
  expect(await publishStatic(client, 7, undefined, dir)).toBe(true);
  expect(posts).toBe(1);
});
