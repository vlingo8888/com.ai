import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readPublicEnv } from "./public-env";

function read(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "public-env-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return readPublicEnv(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("only NEXT_PUBLIC_ names are read, .env.local before .env", () => {
  const env = read({
    ".env": 'DB_PASSWORD=hunter2\nNEXT_PUBLIC_A=old\nexport NEXT_PUBLIC_B="Quán \\"Mộc" # note\nXNEXT_PUBLIC_C=1\nNEXT_PUBLIC_D=x # note',
    ".env.local": "NEXT_PUBLIC_A='new $1'\nSTRIPE_SECRET=sk",
    ".env.development": "NEXT_PUBLIC_DEV=1",
  });
  expect(env.values.NEXT_PUBLIC_A).toBe("new $1");
  expect(env.values.NEXT_PUBLIC_D).toBe("x");
  expect(Object.keys(env.values)).toEqual(["NEXT_PUBLIC_A", "NEXT_PUBLIC_B", "NEXT_PUBLIC_D"]);
  expect(JSON.stringify(env)).not.toMatch(/hunter2|sk"/);
});

test("a value that would carry a secret is left out, not expanded", () => {
  const env = read({
    ".env": "DB_PASSWORD=hunter2\nNEXT_PUBLIC_X=postgres://u:$DB_PASSWORD@h\nNEXT_PUBLIC_Y=${DB_PASSWORD:-a}\nNEXT_PUBLIC_HOST=shop.vn\nNEXT_PUBLIC_Z=https://${NEXT_PUBLIC_HOST}/a\nNEXT_PUBLIC_VIA=$NEXT_PUBLIC_X",
  });
  expect(env.values).toEqual({ NEXT_PUBLIC_HOST: "shop.vn", NEXT_PUBLIC_Z: "https://shop.vn/a" });
  expect(env.skipped.map((s) => [s.name, s.reason])).toEqual([["NEXT_PUBLIC_VIA", "refers"], ["NEXT_PUBLIC_X", "refers"], ["NEXT_PUBLIC_Y", "refers"]]);
  expect(JSON.stringify(env)).not.toContain("hunter2");
});

test("a live address in a later file wins over an address of this computer", () => {
  const env = read({
    ".env.local": "NEXT_PUBLIC_API=http://localhost:3000\nNEXT_PUBLIC_B=http://localhost:1\nNEXT_PUBLIC_C=https://local.vn",
    ".env.production": "NEXT_PUBLIC_API=https://api.shop.vn\nNEXT_PUBLIC_B=\nNEXT_PUBLIC_C=https://prod.vn",
    ".env": "NEXT_PUBLIC_API=https://old.shop.vn",
  });
  expect(env.values).toEqual({ NEXT_PUBLIC_API: "https://api.shop.vn", NEXT_PUBLIC_C: "https://local.vn" });
  expect(env.skipped).toEqual([{ name: "NEXT_PUBLIC_B", reason: "local" }]);
});

test("a live address also wins over one built from an address of this computer, or an unusable one in between", () => {
  const env = read({
    ".env.local": "NEXT_PUBLIC_HOST=localhost:3000\nNEXT_PUBLIC_API=http://$NEXT_PUBLIC_HOST/api\nNEXT_PUBLIC_B=http://localhost:1",
    ".env.production": "NEXT_PUBLIC_API=https://api.shop.vn\nNEXT_PUBLIC_B=https://$SECRET_HOST",
    ".env": "NEXT_PUBLIC_B=https://b.shop.vn",
  });
  expect(env.values).toEqual({ NEXT_PUBLIC_API: "https://api.shop.vn", NEXT_PUBLIC_B: "https://b.shop.vn" });
  expect(env.skipped).toEqual([{ name: "NEXT_PUBLIC_HOST", reason: "local" }]);
});

test("addresses of this computer are left out", () => {
  const env = read({ ".env": "NEXT_PUBLIC_API=http://localhost:3000\nNEXT_PUBLIC_IP=127.0.0.1:80\nNEXT_PUBLIC_OK=https://localhost.shop.vn\nNEXT_PUBLIC_V6=http://[::1]:3000" });
  expect(Object.keys(env.values)).toEqual(["NEXT_PUBLIC_OK"]);
  expect(env.skipped.every((s) => s.reason === "local")).toBe(true);
});
