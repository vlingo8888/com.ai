import { afterEach, beforeEach, expect, test } from "bun:test";
import { failureHint, NataApiClient } from "./api";

let studio: string | undefined;
beforeEach(() => {
  studio = process.env.COM_STUDIO;
  delete process.env.COM_STUDIO;
  process.env.COM_STALL_TIMEOUT_MS = "300";
});
afterEach(() => {
  delete process.env.COM_STALL_TIMEOUT_MS;
  if (studio !== undefined) process.env.COM_STUDIO = studio;
});

test("failureHint names `com login` only when the login is the problem", () => {
  expect(failureHint("Failed to save view files (401): Unauthorized")).toContain("com login");
  expect(failureHint("Build failed:\napp/page.tsx:1: Unexpected token")).toBeUndefined();
  expect(failureHint("fetch failed: ECONNREFUSED") ?? "").not.toContain("com login");
  process.env.COM_STUDIO = "1";
  expect(failureHint("Failed (401)")).toBeUndefined();
  delete process.env.COM_STUDIO;
});

/** Sends half of the answer, then nothing */
test("a prepare whose download stops fails instead of hanging", async () => {
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"files":[')) })),
  });
  try {
    const started = Date.now();
    await expect(new NataApiClient(`http://localhost:${server.port}`, "t").prepareStaticPublish(1)).rejects.toThrow("timed out");
    expect(Date.now() - started).toBeLessThan(3000);
  } finally {
    server.stop(true);
  }
});

test("a slow download that keeps moving is not cut", async () => {
  const text = JSON.stringify({ unchanged: true, files: [] });
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(c) {
            for (const ch of text) {
              c.enqueue(new TextEncoder().encode(ch));
              await Bun.sleep(25);
            }
            c.close();
          },
        })
      ),
  });
  try {
    expect((await new NataApiClient(`http://localhost:${server.port}`, "t").prepareStaticPublish(1)).unchanged).toBe(true);
  } finally {
    server.stop(true);
  }
});
