import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SERVER_PACKAGES } from "../core/server-code";
import { currentAgentsGuide, generateAgentsGuide } from "./ai_guidelines";

test("the guide teaches code that works once published", () => {
  const guide = generateAgentsGuide("Shop", 1);
  expect(guide).toContain('import { cookies } from "next/headers"');
  expect(guide).not.toMatch(/import \{[^}\n]*cookies[^}\n]*\} from "core"/);
  expect(guide).not.toContain('{ folder: "');
  for (const name of SERVER_PACKAGES) expect(guide).toContain(`\`${name}\``);
});

test("a guide from before the AI packages learns about them", () => {
  const dir = mkdtempSync(join(tmpdir(), "guide-"));
  try {
    const old = "Mine\n- **npm packages in server code:** only `zod`, `kysely`, `axios`, `lodash`, `dayjs`, `date-fns`, `moment`, `uuid`, `qs`, `query-string`, `pako`, `xlsx`, `exceljs`, `jsonwebtoken`, `bcrypt`, `bcryptjs` exist there. Call other services (OpenAI, Stripe, email) with `fetch`.";
    const now = generateAgentsGuide("Shop", 1).split("\n").find((line) => line.startsWith("- **npm packages"))!;
    const guide = generateAgentsGuide("Shop", 1).replace(now, () => old);
    writeFileSync(join(dir, "AGENTS.md"), guide);
    const fixed = currentAgentsGuide(dir, "Shop", 1).content;
    expect(fixed).toContain("Mine\n" + now);
    expect(fixed).not.toContain("(OpenAI, Stripe, email)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing AGENTS.md gets the corrections and keeps what the user wrote", () => {
  const dir = mkdtempSync(join(tmpdir(), "guide-"));
  try {
    const old = generateAgentsGuide("Shop", 1).replace('import { cookies } from "next/headers"; // not from "core"', 'import { cookies } from "core";') + "\nMy own rule\n";
    writeFileSync(join(dir, "AGENTS.md"), old);
    const fixed = currentAgentsGuide(dir, "Shop", 1).content;
    expect(fixed).toContain("My own rule");
    expect(fixed).not.toContain('import { cookies } from "core"');
    writeFileSync(join(dir, "AGENTS.md"), fixed);
    expect(currentAgentsGuide(dir, "Shop", 1).content).toBe(fixed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
