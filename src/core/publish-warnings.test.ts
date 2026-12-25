import { expect, test } from "bun:test";
import { publishWarnings } from "./publish-warnings";
import { brokenServerFiles, unavailablePackages } from "./server-code";

test("only what may fail for visitors is a warning, the rest are notes", () => {
  const { items, notes } = publishWarnings({
    build: [
      "qr-scanner: not in the publisher's package list, using its latest version",
      "app/page.tsx: @/components/nope",
      "middleware.ts: does not run in the published app; check it",
      "app/page.tsx: NEXT_PUBLIC_API has no value in the published app",
    ],
    files: [{ path: "app/page.tsx", content: "fetch(process.env.NEXT_PUBLIC_API)" }],
    env: { values: {}, skipped: [{ name: "NEXT_PUBLIC_API", reason: "local" }, { name: "NEXT_PUBLIC_UNUSED", reason: "local" }] },
    keptPublic: ["/logo.png"],
  });
  expect(notes).toEqual(["qr-scanner: not in the publisher's package list, using its latest version"]);
  expect(items.length).toBe(4);
  expect(items[1]).toContain('app/page.tsx: cannot find "@/components/nope"');
  expect(items[3]).toContain("NEXT_PUBLIC_API: not published");
  expect(items[0]).toContain("public/logo.png");
});

test("files kept on the site: one line that names them all", () => {
  const keptPublic = ["/a.png", "/b, c.png", "/d.png", "/e.png", "/f.png", "/img/g.png"];
  const { items } = publishWarnings({ build: [], keptPublic });
  expect(items.length).toBe(1);
  expect(items[0].split(": kept on the site although")[0].split(", public/")).toEqual(["public/a.png", "b, c.png", "d.png", "e.png", "f.png", "img/g.png"]);
  expect(items[0]).toContain("com publish --remove-public");
});

test("packages the published server does not have, in code it runs", () => {
  const files = [
    { path: "modules/pay/index.ts", content: 'import Stripe from "stripe"; import dayjs from "dayjs"; import { z } from "zod"; import "@/lib/mail"; import { createHash } from "crypto";' },
    { path: "lib/mail.ts", content: 'import nodemailer from "nodemailer"; import type { X } from "some-types";' },
    { path: "app/page.tsx", content: 'import x from "framer-motion";' },
  ];
  expect(unavailablePackages(files).map((p) => p.name).sort()).toEqual(["nodemailer", "stripe"]);
  expect(brokenServerFiles([{ path: "lib/mail.ts", message: "m" }, { path: "app/page.tsx", message: "m" }], files).map((f) => f.path)).toEqual(["lib/mail.ts"]);
});
