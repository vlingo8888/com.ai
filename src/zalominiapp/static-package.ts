// The folder `zmp deploy --existing` uploads: the app built like the static publish (one entry, its
// chunks and the stylesheet, npm packages bundled in), plus the files the Zalo container asks for.
// The container owns the HTML page and loads what `app-config.json` lists: `assets/app.css` and the
// classic script `assets/app.js`, which then imports the app's entry module from the same folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";

export interface ZaloStaticPayload {
  /** File name of the entry module (`entry-<hash>.js`) */
  entry: string;
  css?: string;
  files: Array<{ path: string; text?: string; base64?: string }>;
}

export interface ZaloPackageOptions {
  viewId: number;
  /** Backend the app's `modules/` and `functions/` calls go to (`…/api/client`) */
  apiBase: string;
  title?: string;
}

/**
 * The static runtime routes by the page URL, and in Zalo that URL is the container's (its own path,
 * not the app's): every route would be "not found". For this package the router keeps its routes
 * in memory and starts on "/". Only `app.tsx` of the publisher's runtime changes, in this build.
 * A newer runtime takes this from `window.__STATIC__.router` (set by the bootstrap below) and is
 * built as it is.
 */
export function zaloRuntimePatch(name: string, source: string): string {
  if (name !== "app.tsx" || source.includes("__STATIC__?.router")) return source;
  const edits: Array<[string, string]> = [
    ['<RouterProvider routes={routes} mode="history">', '<RouterProvider routes={routes} mode="memory" initialPath="/">'],
    ["const branch = getMatchedBranch(window.location.pathname, routes);", 'const branch = getMatchedBranch("/", routes);'],
  ];
  let out = source;
  for (const [from, to] of edits) {
    if (!out.includes(from)) throw new Error("The publisher's runtime changed: update `com` to package Zalo Mini Apps");
    out = out.replace(from, () => to);
  }
  return out;
}

/** `assets/app.js`: sets up what the static runtime reads, then loads the entry next to this script. */
export function zaloBootstrap(entry: string, options: ZaloPackageOptions): string {
  const boot = JSON.stringify({ viewId: options.viewId, apiBase: options.apiBase, router: { mode: "memory", path: "/" } });
  return `// Com.AI.VN Zalo Mini App (static build)
(function () {
  var script = document.currentScript || document.querySelector('script[src*="assets/app.js"]');
  var assets = new URL(".", script && script.src ? script.src : window.location.href).href;
  window.__STATIC__ = ${boot};

  function closeLoading() {
    try {
      if (window.ZaloJavaScriptBridge && typeof window.ZaloJavaScriptBridge.closeLoading === "function") {
        window.ZaloJavaScriptBridge.closeLoading();
      }
    } catch (e) {}
  }

  function start() {
    if (!document.getElementById("root")) {
      var root = document.createElement("div");
      root.id = "root";
      (document.getElementById("app") || document.body).appendChild(root);
    }
    // Files the app imports by a relative URL (images…) are in this folder
    if (!document.querySelector("base")) {
      var base = document.createElement("base");
      base.href = assets;
      document.head.appendChild(base);
    }
    import(assets + ${JSON.stringify(entry)}).then(closeLoading, function (err) {
      closeLoading();
      console.error("[Com.AI.VN] Could not start the app:", err);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
`;
}

const safeName = (path: string) => !!path && !path.startsWith("/") && !path.split(/[\\/]/).includes("..");

/** Writes the package into `outputDir`. Resolves with the number of files and their total size. */
export function writeZaloPackage(
  projectDir: string,
  outputDir: string,
  payload: ZaloStaticPayload,
  options: ZaloPackageOptions
): { files: number; bytes: number } {
  const assetsDir = join(outputDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  let files = 0;
  let bytes = 0;
  const write = (file: string, content: string | Uint8Array) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    files++;
    bytes += typeof content === "string" ? Buffer.byteLength(content) : content.length;
  };

  for (const f of payload.files) {
    if (!safeName(f.path)) throw new Error(`Unexpected file name in the build: ${f.path}`);
    write(join(assetsDir, f.path), f.text ?? new Uint8Array(Buffer.from(f.base64 ?? "", "base64")));
  }
  if (!payload.files.some((f) => f.path === payload.entry)) throw new Error("The build has no entry file");
  write(join(assetsDir, "app.css"), payload.css ?? "");
  write(join(assetsDir, "app.js"), zaloBootstrap(payload.entry, options));

  // app-config.json: the project's own (title, colors, appId…), with the files of this build
  const configSrc = join(projectDir, "app-config.json");
  let config: Record<string, any> = {};
  if (existsSync(configSrc)) {
    try {
      config = JSON.parse(readFileSync(configSrc, "utf-8"));
    } catch (err: any) {
      throw new Error(`app-config.json: ${err.message}`);
    }
  }
  const title = options.title || config.app?.title || "Zalo Mini App";
  config = {
    ...config,
    app: { title, headerTitle: title, headerColor: "#0068FF", textColor: "white", statusBar: "transparent", leftAction: "onlyBack", ...config.app },
    listCSS: ["assets/app.css"],
    listSyncJS: ["assets/app.js"],
    listAsyncJS: [],
  };
  write(join(outputDir, "app-config.json"), JSON.stringify(config, null, 2) + "\n");

  const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  write(
    join(outputDir, "index.html"),
    `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="./assets/app.css">
</head>
<body>
  <div id="app"></div>
  <script src="./assets/app.js"></script>
</body>
</html>
`
  );
  return { files, bytes };
}
