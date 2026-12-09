import { resolve } from "path";
import { NataApiClient, SaveConflictError } from "../core/api";
import { getLocalViewConfig, saveLocalViewConfig } from "../core/config";
import { logger, colors } from "../core/logger";
import { compileAllEs5 } from "../core/es5";
import { studioEvent } from "../core/studio";
import { collectProjectFiles, computeDeleted, recordSave } from "./save";
import { buildStaticApp, STAGE_PERCENT, type StaticPublishStage } from "../core/static-build";
import { collectPublicFiles, publicPayload, samePublicFiles } from "../core/public-files";

const STAGE_LABEL: Record<StaticPublishStage, string> = {
  prepare: "Preparing",
  compiler: "Loading the compiler",
  packages: "Downloading npm packages",
  bundle: "Bundling the app and its packages",
  css: "Generating CSS (Tailwind)",
  package: "Packaging the files",
  upload: "Uploading",
  done: "Done",
};

/**
 * The static publish: builds the app on this machine, and the server only stores the files.
 * Builds once more when the code changed on the server meanwhile (409). Resolves with true when
 * the published app already has this code (and these `public/` files).
 *
 * With `dir`, the project's `public/` folder is published too, served at the site root like
 * Next.js (`public/figma/a.png` → `/figma/a.png`): only files the current deploy lacks are sent.
 */
export async function publishStatic(
  client: NataApiClient,
  viewId: number,
  onProgress: (stage: StaticPublishStage, percent: number) => void = () => {},
  dir?: string
): Promise<boolean> {
  const report = (stage: StaticPublishStage) => onProgress(stage, STAGE_PERCENT[stage]);
  const publicFiles = dir ? collectPublicFiles(dir) : null;
  for (let attempt = 1; ; attempt++) {
    report("prepare");
    const prepared = await client.prepareStaticPublish(viewId);
    // A publisher without `public/` support does not send the field: send nothing then
    const currentPublic = prepared.public as Record<string, string> | undefined;
    const withPublic = publicFiles && currentPublic ? publicFiles : null;
    if (prepared.unchanged && (!withPublic || samePublicFiles(withPublic, currentPublic!))) {
      report("done");
      return true;
    }
    const payload = await buildStaticApp(prepared, report);
    if (!payload.ok) {
      const errors = (payload.errors ?? [])
        .slice(0, 10)
        .map((e: any) => (e.file ? `${e.file}:${e.line}: ${e.text}` : e.text));
      throw new Error(`Build failed:\n${errors.join("\n")}`);
    }
    report("upload");
    if (withPublic) payload.public = publicPayload(withPublic, currentPublic!);
    const res = await client.uploadStaticPublish(viewId, payload);
    if (res.status === "conflict" && attempt < 2) continue;
    if (res.status === "conflict") throw new Error("The code changed on the server during the publish; run `com publish` again");
    report("done");
    return false;
  }
}

export interface PublishOptions {
  dir?: string;
  viewId?: number | string;
  api?: string;
  token?: string;
  domain?: string;
  skipSave?: boolean;
}

export async function publishCommand(options: PublishOptions = {}) {
  const targetDir = resolve(process.cwd(), options.dir || ".");
  const localConfig = getLocalViewConfig(targetDir);

  const viewIdArg = options.viewId || localConfig?.viewId;

  if (!viewIdArg) {
    logger.hero();
    logger.error(
      "No View ID found in this directory.",
      "Ensure you are inside a cloned view project (with .nata/view.json) or specify viewId:\n    com publish --view <viewId>\n    com publish <viewId>"
    );
    process.exit(1);
  }

  const viewId = typeof viewIdArg === "string" ? parseInt(viewIdArg.replace(/^view_/, ""), 10) : viewIdArg;

  if (!viewId || isNaN(viewId)) {
    logger.error("Please provide a valid viewId", "Usage: com publish [options]");
    process.exit(1);
  }

  const apiUrl = options.api || localConfig?.apiUrl || "https://base.myworkbeast.com";
  const token = options.token;
  const client = new NataApiClient(apiUrl, token);

  logger.hero();
  console.log(`\n  ${colors.bold}${colors.indigo}◆ PUBLISHING VIEW #${viewId} TO PRODUCTION${colors.reset}\n`);

  // Step 1: Save/sync latest code to Cloud before publishing (unless --skip-save)
  if (!options.skipSave) {
    const spinner = logger.spinner("Packaging and syncing latest changes to Cloud before publishing...");
    // Only code: the publish builds nothing else, and other files stay as they are on the server
    const files = collectProjectFiles(targetDir, targetDir, [], true);
    const deleted = computeDeleted(targetDir, localConfig?.files, new Set(files.map((f) => f.path)));
    if (files.length > 0 || deleted.length > 0) {
      try {
        const failed: Array<{ path: string; message: string }> = [];
        const rawFilesPayload = compileAllEs5(
          files.map((f) => ({ path: f.path, content: f.content })),
          failed
        );
        if (failed.length > 0) {
          spinner.stop(false, `${failed.length} file(s) did not compile`);
          for (const f of failed) {
            console.log(`    ${colors.red}✖ ${f.path}${colors.reset} ${colors.darkGray}${f.message.split("\n")[0]}${colors.reset}`);
          }
          logger.error("Fix these files before publishing: the published app cannot run them.");
          process.exit(1);
        }
        // Same save as `com save`: merge keeps binary files on the server, and the base version
        // catches edits made elsewhere instead of overwriting them.
        const res = await client.saveViewRawFiles(viewId, rawFilesPayload, {
          name: localConfig?.name,
          mode: "merge",
          deleted,
          baseUpdatedAt: localConfig?.remoteUpdatedAt,
        });
        if (localConfig) recordSave(targetDir, localConfig, files, deleted, res.updated_at);
        spinner.stop(true, `Synced ${files.length} files to Cloud`);
      } catch (err: any) {
        spinner.stop(false, "Failed to sync local files");
        if (err instanceof SaveConflictError) {
          logger.error(
            "The view was changed on the server since your last clone/save.",
            `Compare first with \`com clone ${viewId} --dir <other-dir>\`, or overwrite with \`com save --force\`, then \`com publish --skip-save\`.`
          );
          process.exit(1);
        }
        logger.error(err.message || String(err), "Could not save files before publishing.");
        process.exit(1);
      }
    } else {
      spinner.stop(true, "No local files needed to sync");
    }
  }

  // Step 2: build here and upload the files (the server builds nothing)
  if (options.domain) {
    logger.warn("--domain is ignored: the publish keeps the view's domains (set them in the editor or the COM app)");
  }
  const pubSpinner = logger.spinner(`Publishing View #${viewId}...`);
  const startTime = Date.now();

  try {
    const unchanged = await publishStatic(client, viewId, (stage, percent) => {
      studioEvent({ type: "publish-progress", stage, percent });
      pubSpinner.update(`Publishing View #${viewId} ${colors.bold}${percent}%${colors.reset} ${colors.darkGray}${STAGE_LABEL[stage]}${colors.reset}`);
    }, targetDir);

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    pubSpinner.stop(
      true,
      unchanged ? `View #${viewId} is already published with this code` : `Successfully published View #${viewId} in ${elapsed}s`
    );

    const details = await client.getViewDetails(viewId).catch(() => undefined);
    // Record the server's `updated_at` after publishing, or the next save may report a false
    // conflict (re-read the config: the save above already updated it)
    const latestConfig = getLocalViewConfig(targetDir);
    if (latestConfig) {
      saveLocalViewConfig(targetDir, {
        ...latestConfig,
        remoteUpdatedAt: details?.updated_at ?? latestConfig.remoteUpdatedAt,
        lastSyncedAt: new Date().toISOString(),
      });
    }

    const domains = details?.domains ?? [];
    const domainDisplay = domains[0] || "(none yet: add one in the editor or the COM app)";
    const liveUrl = domains[0] ? `https://${domains[0]}` : `${apiUrl}/api/views/${viewId}`;

    logger.card("PUBLISH SUMMARY", [
      { label: "View Name", value: localConfig?.name || `View #${viewId}`, color: colors.bold + colors.white },
      { label: "View ID", value: String(viewId), color: colors.sky },
      { label: "Production Status", value: "Active / Published (Live)", color: colors.emerald },
      { label: "Public Endpoint", value: liveUrl, color: colors.bold + colors.cyan },
      { label: "Assigned Domain", value: domainDisplay, color: colors.yellow },
      { label: "Cloud Server", value: apiUrl, color: colors.darkGray },
      { label: "Published At", value: new Date().toLocaleTimeString(), color: colors.darkGray },
    ]);

    logger.nextSteps([
      { cmd: `com dev`, desc: "Continue development on local server" },
      { cmd: `open ${liveUrl}`, desc: "Open live view in web browser" },
    ]);
  } catch (err: any) {
    pubSpinner.stop(false, `Failed to publish View #${viewId}`);
    logger.error(
      err.message || String(err),
      "Check server logs or verify authentication with `com login`"
    );
    process.exit(1);
  }
}
