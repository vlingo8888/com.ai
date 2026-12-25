import { existsSync, mkdirSync, copyFileSync, writeFileSync } from "fs";
import { join, relative, resolve } from "path";
import { logger, colors } from "../core/logger";
import { findEngineBinary, isZaloMiniAppProject } from "./dev";
import { engineEnv } from "../core/binaries";
import { prerenderPayloads } from "../zalominiapp/prerender";
import { execReplace } from "../core/exec";
import { ensurePackages } from "../store/ensure";
import { configWantsStandalone, createStandalone } from "./standalone";
import { NataApiClient } from "../core/api";
import { getLocalViewConfig } from "../core/config";
import { studioEvent } from "../core/studio";
import { buildFailure, buildStaticApp, STAGE_PERCENT, type StaticPublishStage } from "../core/static-build";
import { readPublicEnv } from "../core/public-env";
import { publishWarnings } from "../core/publish-warnings";
import { writeZaloPackage, zaloRuntimePatch } from "../zalominiapp/static-package";
import { collectProjectFiles } from "./save";

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** `com build --standalone`: the folder to copy to the server, and how to run it there */
function writeStandalone(projectDir: string, engine: string, options: BuildOptions) {
  const spinner = logger.spinner("Assembling the standalone server...");
  const result = createStandalone(projectDir, { outDir: options.standaloneOut, bundleCom: options.bundleCom, engine });
  spinner.stop(true, "Standalone server ready");
  const fromCwd = relative(process.cwd(), result.outDir);
  const rel = fromCwd && !fromCwd.startsWith("..") ? fromCwd : result.outDir;
  const run = result.bundledCom ? "./com start --port 3000" : "com start --port 3000";
  logger.card("STANDALONE BUILD", [
    { label: "Folder", value: result.outDir, color: colors.green },
    { label: "Size", value: formatBytes(result.bytes), color: colors.sky },
    { label: "Packages", value: `${result.packages} (production only)`, color: colors.sky },
    ...(result.frameworkReact ? [{ label: "React", value: `framework ${result.frameworkReact} (bundled)`, color: colors.sky }] : []),
    { label: "com", value: result.bundledCom ? "bundled (./com)" : "install com on the server", color: colors.sky },
    { label: "Run here", value: `com start --standalone`, color: colors.yellow },
    { label: "Deploy", value: `rsync -a ${rel}/ server:/srv/app/  then  cd /srv/app && ${run}`, color: colors.yellow },
  ]);
  for (const warning of result.warnings) logger.warn(warning);
  logger.info(`Packages are for ${process.platform}-${process.arch}: build on the OS / CPU the server runs (native addons differ)`);
}

export interface BuildOptions {
  dir?: string;
  target?: "web" | "zalo";
  outDir?: string;
  /** Also make `.nata/standalone` (or `standaloneOut`): what `com start` serves with no install */
  standalone?: boolean;
  standaloneOut?: string;
  /** Copy the `com` executable and the engine into the standalone folder */
  bundleCom?: boolean;
  /** Zalo: the cloud app this project belongs to (default: `.nata/view.json`), its API and token */
  viewId?: number | string;
  api?: string;
  token?: string;
}

/**
 * The Zalo Mini App package of a project linked to a cloud app: the same build as `com publish`
 * (static-build.ts), from the files on this machine, written to `outputDir` instead of uploaded.
 * The server only tells which builder and package versions to use; nothing is published.
 */
async function buildZaloStatic(
  projectDir: string,
  outputDir: string,
  view: { viewId: number; apiUrl?: string; token?: string; name?: string },
  onStage: (stage: StaticPublishStage, receivedBytes?: number, totalBytes?: number) => void
) {
  const client = new NataApiClient(view.apiUrl, view.token);
  onStage("prepare");
  const prepared = await client.prepareStaticPublish(view.viewId, (received, total) => onStage("prepare", received, total));
  const local = collectProjectFiles(projectDir, projectDir, [], true).map((f) => ({ path: f.path, content: f.content }));
  // Files the app imports are loaded from the package's own folder (the bootstrap sets <base>)
  const env = readPublicEnv(projectDir);
  const payload = await buildStaticApp({ ...prepared, ...(local.length > 0 ? { files: local } : {}), publicPath: "./" }, onStage, {
    patchRuntime: zaloRuntimePatch,
    publicEnv: env.values,
  });
  if (!payload.ok) throw buildFailure(payload);
  onStage("package");
  const written = writeZaloPackage(projectDir, outputDir, payload, {
    viewId: view.viewId,
    apiBase: `${client.baseUrl}/api/client`,
    title: view.name,
  });
  onStage("done");
  const { items, notes } = publishWarnings({ build: payload.missingImports ?? [], files: local, env });
  return { ...written, warnings: { items: [...written.warnings, ...items], notes } };
}

export async function buildCommand(options: BuildOptions = {}) {
  logger.hero();

  const projectDir = resolve(process.cwd(), options.dir || ".");
  const isZmp = options.target === "zalo" || (!options.target && isZaloMiniAppProject(projectDir));
  const targetMode = isZmp ? "zalo" : "web";
  const outputDir = resolve(projectDir, options.outDir || (isZmp ? "dist" : ".nata/build"));

  logger.section(`BUILDING FOR ${isZmp ? "ZALO MINI APP" : "PRODUCTION WEB"}`);

  const spinner = logger.spinner(
    isZmp
      ? "Packaging Zalo Mini App static distribution..."
      : "Optimizing production bundle via Rust Engine..."
  );

  try {
    if (!existsSync(outputDir)) {
      mkdirSync(outputDir, { recursive: true });
    }

    const localView = isZmp ? getLocalViewConfig(projectDir) : null;
    const viewIdArg = options.viewId ?? localView?.viewId;
    const viewId = typeof viewIdArg === "string" ? parseInt(viewIdArg.replace(/^view_/, ""), 10) : viewIdArg;
    if (isZmp && viewId && !isNaN(viewId)) {
      const result = await buildZaloStatic(
        projectDir,
        outputDir,
        { viewId, apiUrl: options.api || localView?.apiUrl, token: options.token, name: localView?.name },
        (stage, sentBytes, totalBytes) => {
          studioEvent({ type: "publish-progress", stage, percent: STAGE_PERCENT[stage], sentBytes, totalBytes });
          spinner.update(`Packaging Zalo Mini App ${colors.bold}${STAGE_PERCENT[stage]}%${colors.reset}`);
        }
      );
      spinner.stop(true, "Zalo Mini App packaged successfully");
      logger.card("ZALO MINI APP BUILD COMPLETE", [
        { label: "Target", value: "📱 Zalo Mini App (static bundle)", color: colors.bold + colors.cyan },
        { label: "Output Directory", value: outputDir, color: colors.green },
        { label: "Files", value: `${result.files} (${formatBytes(result.bytes)})`, color: colors.sky },
        { label: "Deploy Command", value: `zmp deploy --existing --outputDir ${relative(process.cwd(), outputDir) || "."}`, color: colors.yellow },
      ]);
      const { items, notes } = result.warnings;
      if (items.length > 0) studioEvent({ type: "publish-warnings", items: items.slice(0, 20) });
      for (const warning of [...items, ...notes].slice(0, 10)) logger.warn(warning);
    } else if (isZmp) {
      // Not linked to a cloud app: only the shell (the app's code is served by `com dev`)
      // 1. Ensure app-config.json exists
      const configSrc = join(projectDir, "app-config.json");
      const configDest = join(outputDir, "app-config.json");
      if (existsSync(configSrc)) {
        copyFileSync(configSrc, configDest);
      } else {
        const defaultConfig = {
          app: {
            title: "Zalo Mini App",
            headerTitle: "Zalo Mini App",
            headerColor: "#0068FF",
            textColor: "white",
            statusBar: "transparent",
            leftAction: "onlyBack",
          },
          pages: ["pages/index/index"],
          listCSS: ["assets/app.css"],
          listSyncJS: ["assets/app.js"],
        };
        writeFileSync(configDest, JSON.stringify(defaultConfig, null, 2));
      }

      // 2. Generate minimal app entry shell
      const assetsDir = join(outputDir, "assets");
      if (!existsSync(assetsDir)) {
        mkdirSync(assetsDir, { recursive: true });
      }

      // 3. Prerendered payloads of static routes (read by the router before asking the backend)
      const engine = findEngineBinary();
      let prerendered: Record<string, string> = {};
      let prerenderFailed: string[] = [];
      if (engine) {
        spinner.update("Prerendering static routes...");
        const result = await prerenderPayloads(projectDir, outputDir, engine);
        prerendered = result.manifest;
        prerenderFailed = result.failed;
      }

      const htmlEntry = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Zalo Mini App</title>
  <link rel="stylesheet" href="./assets/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__NATA_PRERENDERED__ = ${JSON.stringify(prerendered)};</script>
  <script src="./assets/app.js"></script>
</body>
</html>`;
      writeFileSync(join(outputDir, "index.html"), htmlEntry);
      writeFileSync(join(outputDir, "app.html"), htmlEntry);

      spinner.stop(true, "Zalo Mini App packaged successfully");

      logger.card("ZALO MINI APP BUILD COMPLETE", [
        { label: "Target", value: "📱 Zalo Mini App (ZMP SPA Bundle)", color: colors.bold + colors.cyan },
        { label: "Output Directory", value: outputDir, color: colors.green },
        { label: "Config File", value: join(outputDir, "app-config.json"), color: colors.sky },
        {
          label: "Prerendered",
          value: engine
            ? `${Object.keys(prerendered).length} static route(s)${prerenderFailed.length ? `, failed: ${prerenderFailed.join(", ")}` : ""}`
            : "skipped (engine binary not found)",
          color: colors.sky,
        },
        { label: "Deploy Command", value: "zmp deploy (or open in Zalo Mini App Studio)", color: colors.yellow },
      ]);
    } else {
      spinner.stop(true, "Building with the Rust engine");
      const engine = findEngineBinary();
      if (!engine) throw new Error("Engine binary not found: reinstall @com.ai.vn/cli or set COM_COMPILER_PATH");
      // The engine prints the route table; output goes to .nata/build (and `output` of next.config)
      const args = ["build", "--dir", projectDir, "--target", "web"];
      await ensurePackages(projectDir, { quiet: true });
      const standalone = options.standalone || !!options.bundleCom || configWantsStandalone(projectDir);
      const env = {
        ...process.env,
        ...engineEnv(projectDir),
        COM_MANAGED: "1",
        // The standalone folder prints its own next steps
        ...(standalone ? {} : { COM_BUILD_NEXT_STEPS: "1" }),
      };
      // Nothing is left to do here once the engine runs: let it take over this process
      if (!standalone) execReplace(engine, args, env);
      const proc = Bun.spawn([engine, ...args], {
        stdout: "inherit",
        stderr: "inherit",
        stdin: "ignore",
        env,
      });
      const code = await proc.exited;
      // The engine printed the next steps (COM_BUILD_NEXT_STEPS)
      if (code !== 0) process.exit(code);
      if (standalone) writeStandalone(projectDir, engine, options);
    }
  } catch (err: any) {
    spinner.stop(false, "Build failed");
    logger.error("Build execution error", err.message || String(err));
    process.exit(1);
  }
}
