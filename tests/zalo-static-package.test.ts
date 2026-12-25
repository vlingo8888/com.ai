import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeZaloPackage, zaloBootstrap, zaloRuntimePatch } from "../src/zalominiapp/static-package";

describe("Zalo Mini App static package", () => {
  it("writes the build, the bootstrap and an app-config.json that lists them", () => {
    const project = mkdtempSync(join(tmpdir(), "zalo-pkg-src-"));
    const out = mkdtempSync(join(tmpdir(), "zalo-pkg-out-"));
    try {
      writeFileSync(join(project, "app-config.json"), JSON.stringify({ appId: "123456", app: { title: "Quán Mộc" }, listSyncJS: [] }));
      const result = writeZaloPackage(
        project,
        out,
        {
          entry: "entry-ABC.js",
          css: ".a{color:red}",
          files: [
            { path: "entry-ABC.js", text: "console.log(1)" },
            { path: "logo-XYZ.png", base64: Buffer.from([1, 2, 3]).toString("base64") },
          ],
        },
        { viewId: 42, apiBase: "https://api.example/api/client" }
      );
      expect(result.files).toBe(6);
      expect(readFileSync(join(out, "assets/entry-ABC.js"), "utf-8")).toBe("console.log(1)");
      expect([...readFileSync(join(out, "assets/logo-XYZ.png"))]).toEqual([1, 2, 3]);
      expect(readFileSync(join(out, "assets/app.css"), "utf-8")).toBe(".a{color:red}");

      const config = JSON.parse(readFileSync(join(out, "app-config.json"), "utf-8"));
      expect(config.appId).toBe("123456");
      expect(config.app.title).toBe("Quán Mộc");
      expect(config.listCSS).toEqual(["assets/app.css"]);
      expect(config.listSyncJS).toEqual(["assets/app.js"]);

      const boot = readFileSync(join(out, "assets/app.js"), "utf-8");
      expect(boot).toContain('window.__STATIC__ = {"viewId":42,"apiBase":"https://api.example/api/client","router":{"mode":"memory","path":"/"}}');
      expect(boot).toContain('import(assets + "entry-ABC.js")');
      expect(existsSync(join(out, "index.html"))).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("packs the public/ files the app names, with paths that work inside Zalo", () => {
    const project = mkdtempSync(join(tmpdir(), "zalo-pkg-src-"));
    const out = mkdtempSync(join(tmpdir(), "zalo-pkg-out-"));
    try {
      mkdirSync(join(project, "public/img"), { recursive: true });
      for (const name of ["logo.png", "bg.jpg", "unused.png", "img/1.png"]) writeFileSync(join(project, "public", name), name);
      const js = 'a("/logo.png");b("/logo.png?x");c("https://x/logo.png");d("/other");e(`/img/${id}.png`);f("url(/logo.png)");g("bg-[url(/logo.png)]")';
      const result = writeZaloPackage(
        project,
        out,
        { entry: "e.js", css: '.a{background:url(/bg.jpg)}.b{background:url("/none.jpg")}', files: [{ path: "e.js", text: js }] },
        { viewId: 1, apiBase: "" }
      );
      expect(readFileSync(join(out, "assets/e.js"), "utf-8")).toBe(js.replace('"/logo.png")', '"./logo.png")').replace('"url(/', '"url(./'));
      expect(readFileSync(join(out, "assets/app.css"), "utf-8")).toBe('.a{background:url(./bg.jpg)}.b{background:url("/none.jpg")}');
      expect(readFileSync(join(out, "assets/logo.png"), "utf-8")).toBe("logo.png");
      expect(existsSync(join(out, "assets/unused.png"))).toBe(false);
      expect(result.warnings.length).toBe(1);
      expect(result.warnings[0]).toContain("public/img/");
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses file names that leave the package", () => {
    const out = mkdtempSync(join(tmpdir(), "zalo-pkg-out-"));
    try {
      expect(() =>
        writeZaloPackage(out, out, { entry: "e.js", files: [{ path: "../e.js", text: "" }] }, { viewId: 1, apiBase: "" })
      ).toThrow("Unexpected file name");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("routes in memory from / and leaves the other runtime files alone", () => {
    const app = `<RouterProvider routes={routes} mode="history">\n  const branch = getMatchedBranch(window.location.pathname, routes);`;
    const patched = zaloRuntimePatch("app.tsx", app);
    expect(patched).toContain('mode="memory" initialPath="/"');
    expect(patched).toContain('getMatchedBranch("/", routes)');
    expect(zaloRuntimePatch("api.ts", app)).toBe(app);
    expect(() => zaloRuntimePatch("app.tsx", "something else")).toThrow("runtime changed");
    // A runtime that reads the router from window.__STATIC__ needs no patch
    const newer = "const router = window.__STATIC__?.router;";
    expect(zaloRuntimePatch("app.tsx", newer)).toBe(newer);
  });

  it("is a classic script that parses", () => {
    expect(() => new Function(zaloBootstrap("entry.js", { viewId: 1, apiBase: "x" }))).not.toThrow();
  });
});
