import { expect, test } from "bun:test";
import { NataApiClient } from "./api";

/** The bytes the server gets, the size header and the reported progress all agree */
test("uploadStaticPublish reports the bytes sent and sends the whole payload", async () => {
  let received: any;
  let length: string | null = null;
  let encoding: string | null = null;
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      calls++;
      length = req.headers.get("content-length");
      encoding = req.headers.get("transfer-encoding");
      received = await req.json();
      return calls === 1 ? Response.json({ ok: true }) : new Response("", { status: 409 });
    },
  });
  try {
    const client = new NataApiClient(`http://localhost:${server.port}`, "t");
    const payload = { files: "đ".repeat(400_000) };
    const size = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    const sent: Array<[number, number]> = [];
    const res = await client.uploadStaticPublish(1, payload, (n, total) => sent.push([n, total]));
    expect(res).toEqual({ status: "ok", body: { ok: true } });
    expect(received).toEqual(payload);
    expect(length).toBe(String(size));
    expect(encoding).toBeNull();
    expect(sent[0]).toEqual([0, size]);
    expect(sent.at(-1)).toEqual([size, size]);
    expect(sent.length).toBeGreaterThan(10);
    expect((await client.uploadStaticPublish(1, payload)).status).toBe("conflict");
  } finally {
    server.stop(true);
  }
});
