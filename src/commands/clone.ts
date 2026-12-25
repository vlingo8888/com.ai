import { join, dirname, resolve, relative } from "path";
import { existsSync, mkdirSync, readdirSync, rmSync } from "fs";
import { NataApiClient, failureHint } from "../core/api";
import { saveLocalViewConfig, LocalViewConfig } from "../core/config";
import { setupProjectEnvironment } from "../package-manager";
import { generateAgentsGuide, generateFlutterAgentsGuide, isFlutterProject, writeAgentsGuide } from "../templates/ai_guidelines";
import { logger, colors } from "../core/logger";
import { downloadCommit, writeFiles, type DownloadedFile } from "./commit-sync";

export interface CloneOptions {
  dir?: string;
  api?: string;
  token?: string;
  force?: boolean;
  install?: boolean;
}

export async function cloneView(viewIdArg: string | number, options: CloneOptions = {}) {
  const viewId = typeof viewIdArg === "string" ? parseInt(viewIdArg.replace(/^view_/, ""), 10) : viewIdArg;

  if (!viewId || isNaN(viewId)) {
    logger.error("Please provide a valid viewId", "Usage: com clone <viewId>");
    process.exit(1);
  }

  logger.hero();
  console.log(`\n  ${colors.bold}${colors.indigo}◆ INITIALIZING PROJECT FROM VIEW #${viewId}${colors.reset}\n`);

  const client = new NataApiClient(options.api, options.token);

  // Step 1: Fetch metadata & source files from Backend
  const spinner = logger.spinner(`Connecting and downloading source files for View #${viewId}...`);
  let rawData;
  let viewDetails;
  // Newer cloud: the current version (commit) with every file, images included
  let downloaded: DownloadedFile[] | null = null;
  let headCommit: string | undefined;

  const fetchStart = Date.now();
  try {
    try {
      viewDetails = await client.getViewDetails(viewId);
    } catch {}
    const head = await client.getHeadCommit(viewId);
    if (head?.id) {
      downloaded = await downloadCommit(client, viewId, head);
      headCommit = head.id;
      rawData = {
        id: viewId,
        updated_at: head.updated_at,
        files: downloaded.filter((f) => f.text !== undefined).map((f) => ({ path: f.path, content: f.text! })),
      };
    } else {
      rawData = await client.getViewRawFiles(viewId);
    }
    spinner.stop(true, `Successfully fetched project metadata & source tree (${((Date.now() - fetchStart) / 1000).toFixed(2)}s)`);
  } catch (error: any) {
    spinner.stop(false, `Failed to load View #${viewId}`);
    logger.error(error.message, failureHint(error.message));
    process.exit(1);
  }

  const files = rawData.files || [];
  if (files.length === 0) {
    logger.warn(`View #${viewId} currently contains no files on the remote server.`);
  }

  // Step 2: Prepare target directory
  const defaultDirName = viewDetails?.name 
    ? viewDetails.name.toLowerCase().replace(/[^a-z0-9_-]/g, "-") + `-${viewId}`
    : `view-${viewId}`;
    
  const targetDir = resolve(process.cwd(), options.dir || defaultDirName);
  const relTargetDir = relative(process.cwd(), targetDir) || "./";

  if (existsSync(targetDir)) {
    const existingItems = readdirSync(targetDir);
    if (existingItems.length > 0 && !options.force) {
      logger.warn(`Target directory "${relTargetDir}" already exists and is not empty.`);
      console.log(`    ${colors.darkGray}› Use the ${colors.bold}--force${colors.reset}${colors.darkGray} flag to overwrite: ${colors.cyan}com clone ${viewId} --force${colors.reset}\n`);
      process.exit(1);
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }

  // Step 3: Write files to disk
  console.log(`\n  ${colors.bold}${colors.cyan}Extracting files & building directory tree:${colors.reset}`);

  const fileConfigs: LocalViewConfig["files"] = [];
  let totalBytes = 0;

  if (downloaded) {
    await writeFiles(targetDir, downloaded);
    downloaded.forEach((f, i) => {
      totalBytes += f.data.byteLength;
      fileConfigs.push({ path: f.path, size: f.data.byteLength, checksum: f.hash });
      logger.fileItem(f.path, f.data.byteLength, i === downloaded!.length - 1);
    });
  }

  for (let i = 0; i < (downloaded ? 0 : files.length); i++) {
    const file = files[i];
    let cleanPath = (file.path || "index.tsx").replace(/^\.?\//, "");
    if (!cleanPath) cleanPath = "index.tsx";

    const fullFilePath = join(targetDir, cleanPath);
    const parentDir = dirname(fullFilePath);

    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }

    const content = file.content || "";
    await Bun.write(fullFilePath, content);

    const size = Buffer.byteLength(content, "utf-8");
    totalBytes += size;
    fileConfigs.push({
      path: cleanPath,
      size,
    });

    const isLast = i === files.length - 1;
    logger.fileItem(cleanPath, size, isLast);
  }

  // Step 4: Auto-detect imports, generate manifests (package.json, tsconfig.json) & optional install.
  // A mobile view (Flutter UI in lib/, TypeScript backend in modules/) gets the backend's manifests
  // but no web page styles.
  const flutter = isFlutterProject(targetDir);
  const hadGlobalsCss = existsSync(join(targetDir, "app", "globals.css"));
  await setupProjectEnvironment(
    targetDir,
    viewDetails?.name || `view-${viewId}`,
    files,
    { install: options.install }
  );
  if (flutter && !hadGlobalsCss) rmSync(join(targetDir, "app", "globals.css"), { force: true });

  // Step 5: Save local config & auxiliary files
  saveLocalViewConfig(targetDir, {
    viewId,
    apiUrl: client.baseUrl,
    name: viewDetails?.name || `View ${viewId}`,
    dbCode: viewDetails?.db_code,
    clonedAt: new Date().toISOString(),
    remoteUpdatedAt: rawData.updated_at,
    headCommit,
    files: fileConfigs,
  });

  const gitignorePath = join(targetDir, ".gitignore");
  if (!existsSync(gitignorePath)) {
    await Bun.write(gitignorePath, "node_modules\n.DS_Store\n.env.local\n.nata\n");
  }

  // No .env with DATABASE_URL: a fresh clone runs on the embedded PGlite until the developer
  // points it at a database themselves

  const readmePath = join(targetDir, "README.md");
  if (!existsSync(readmePath)) {
    const readmeContent = flutter
      ? `# ${viewDetails?.name || `View ${viewId}`}\n\nMobile app, cloned from **Com.AI.VN View #${viewId}**: Flutter UI in \`lib/\`, TypeScript backend in \`modules/\`.\n\n- Open it in COM Studio to preview: the Dart code is compiled inside the app, the backend runs with \`com dev\`.\n- \`com push\` syncs local changes back to the cloud.\n\nSee [AGENTS.md](./AGENTS.md) for the folder structure and the rules for AI coding assistants.\n`
      : `# ${viewDetails?.name || `View ${viewId}`}\n\nCloned from **Com.AI.VN View #${viewId}**.\n\n## Development\n\`\`\`bash\n# Start the local development & preview server (Zero-Install ESM)\ncom dev\n\n# Sync local changes back to the cloud\ncom push\n\`\`\`\n\n## AI Architecture Guide\nSee [AGENTS.md](./AGENTS.md) for full project architecture, \`core\` database helpers, and \`modules/\` structure for AI coding assistants.\n`;
    await Bun.write(readmePath, readmeContent);
  }

  // AGENTS.md: the guide for AI coding assistants (one file; Flutter apps get their own guide)
  const guideName = viewDetails?.name || `View #${viewId}`;
  // The app's own AGENTS.md (it may hold rules people added) is kept: a fresh one here would be saved over it
  const cloudGuide = files.find((f: { path: string; content?: string }) => f.path.replace(/^\.?\//, "") === "AGENTS.md")?.content;
  await writeAgentsGuide(targetDir, cloudGuide?.trim() ? cloudGuide : flutter ? generateFlutterAgentsGuide(guideName, viewId) : generateAgentsGuide(guideName, viewId));

  // Types of the view's database schema (read only: nothing is written to .env)
  let dbStatusLabel = "No database configured";
  if (viewDetails?.db_code) {
    const dbUrl = `postgresql://postgres:postgres@27.71.25.205:5433/${viewDetails.db_code}`;
    try {
      const { introspectAndGenerateSchema } = await import("./db");
      const res = await introspectAndGenerateSchema(targetDir, dbUrl);
      dbStatusLabel = `${res.tableCount} tables synced (types/db.d.ts)`;
    } catch {
      dbStatusLabel = "Could not sync types - set DATABASE_URL in .env, then run `com db pull`";
    }
  }

  // Summary Card
  logger.card("PROJECT SUMMARY", [
    { label: "View Name", value: viewDetails?.name || `View #${viewId}`, color: colors.bold + colors.white },
    { label: "View ID", value: String(viewId), color: colors.sky },
    { label: "Files Extracted", value: `${fileConfigs.length} files (${(totalBytes / 1024).toFixed(1)} KB)` },
    { label: "Runtime Mode", value: options.install ? "Local node_modules" : "ESM Zero-Install (Instant)", color: colors.emerald },
    { label: "Database Schema", value: dbStatusLabel, color: colors.yellow },
    { label: "AI Guide", value: "AGENTS.md (Created)", color: colors.bold + colors.cyan },
    { label: "Target Directory", value: relTargetDir, color: colors.green },
    { label: "Environment Status", value: "Ready for development", color: colors.emerald },
  ]);

  // Next steps call to action
  logger.nextSteps([
    { cmd: `cd ${relTargetDir}`, desc: "Navigate into the project directory" },
    { cmd: "com dev", desc: flutter ? "Start the backend (the Flutter UI is previewed in COM Studio)" : "Start local preview server with live reload" },
    { cmd: "com push", desc: "Deploy & synchronize changes back to Cloud" },
  ]);
}
