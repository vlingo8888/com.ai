import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, relative, sep } from "path";
import { packagesDir } from "../store";
import { SCHEMA_SQL_RUNTIME } from "./schema-sql";

/**
 * Generates the .nata/core.ts source code with automatic in-memory mockDB
 * for tests and real Postgres / PGlite in production/dev.
 */
export function generateCoreRuntimeCode(): string {
  return `import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Driver,
  type DatabaseConnection,
  type QueryResult as KyselyQueryResult,
  type CompiledQuery,
  sql,
} from "kysely";
import { existsSync } from "fs";
import { join } from "path";

export { sql };

export class HttpError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number = 400) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, HttpError.prototype);
  }

  static badRequest(message: string): HttpError { return new HttpError(message, 400); }
  static unauthorized(message = "Unauthorized"): HttpError { return new HttpError(message, 401); }
  static forbidden(message = "Forbidden"): HttpError { return new HttpError(message, 403); }
  static notFound(message: string): HttpError { return new HttpError(message, 404); }
  static conflict(message: string): HttpError { return new HttpError(message, 409); }
  static unprocessable(message: string): HttpError { return new HttpError(message, 422); }
  static internal(message = "Internal server error"): HttpError { return new HttpError(message, 500); }

  isClientError(): boolean { return this.statusCode >= 400 && this.statusCode < 500; }
  isServerError(): boolean { return this.statusCode >= 500; }
  getStatusCode(): number { return this.statusCode; }
}

// The dev panel lists each query with a sample of its rows: keeping every row of every query made big
// results travel to the engine and stay in its log. Not collected under \`com start\` unless COM_QUERY_LOG=1
const QUERY_LOG_ROWS = 20;
const QUERY_LOG = process.env.NODE_ENV !== "production" || process.env.COM_QUERY_LOG === "1";

class LoggingConnection implements DatabaseConnection {
  constructor(private readonly inner: DatabaseConnection) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<KyselyQueryResult<R>> {
    const start = performance.now();
    const { sql: sqlStr, parameters } = compiledQuery;
    try {
      const res = await this.inner.executeQuery<R>(compiledQuery);
      const duration = Number((performance.now() - start).toFixed(2));
      const rows = res.rows || [];
      const rowCount = Array.isArray(rows) ? rows.length : (res.numAffectedRows !== undefined ? Number(res.numAffectedRows) : 0);
      
      const queryLog = {
        id: "sql_" + Math.random().toString(36).slice(2, 9),
        type: "sql",
        sql: sqlStr,
        parameters: parameters || [],
        response: Array.isArray(rows) && rows.length > QUERY_LOG_ROWS ? rows.slice(0, QUERY_LOG_ROWS) : rows,
        rowCount: rowCount,
        duration_ms: duration,
        status: "success",
        error: null,
        timestamp: new Date().toISOString()
      };
      const logStore = (globalThis as any).__NATA_QUERY_LOGS__ || ((globalThis as any).__NATA_QUERY_LOGS__ = []);
      if (QUERY_LOG) logStore.push(queryLog);

      if (process.env.DEBUG_SQL === "true" || process.env.DEBUG_SQL === "1") {
        const paramStr = parameters && parameters.length > 0 ? \` [\${parameters.map(p => JSON.stringify(p)).join(", ")}]\` : "";
        console.log(\`\\x1b[36m⚡ [SQL]\\x1b[0m \\x1b[1m\${sqlStr}\\x1b[0m\\x1b[90m\${paramStr} (\${duration}ms)\\x1b[0m\`);
      }
      return res;
    } catch (err: any) {
      const duration = Number((performance.now() - start).toFixed(2));
      const paramStr = parameters && parameters.length > 0 ? \` [\${parameters.map(p => JSON.stringify(p)).join(", ")}]\` : "";
      
      const queryLog = {
        id: "sql_" + Math.random().toString(36).slice(2, 9),
        type: "sql",
        sql: sqlStr,
        parameters: parameters || [],
        response: null,
        rowCount: 0,
        duration_ms: duration,
        status: "error",
        error: err?.message || String(err),
        timestamp: new Date().toISOString()
      };
      const logStore = (globalThis as any).__NATA_QUERY_LOGS__ || ((globalThis as any).__NATA_QUERY_LOGS__ = []);
      if (QUERY_LOG) logStore.push(queryLog);

      if (process.env.COM_DEV_QUERY_LOG !== "1") {
        console.error(\`\\x1b[31m✖ [SQL Error]\\x1b[0m \\x1b[1m\${sqlStr}\\x1b[0m\\x1b[90m\${paramStr} (\${duration}ms)\\x1b[0m\`);
        console.error(\`\\x1b[31m  ↳ Error:\\x1b[0m \${err?.message || err}\`);
      }
      throw err;
    }
  }

  async *streamQuery<R>(compiledQuery: CompiledQuery, chunkSize?: number): AsyncIterableIterator<KyselyQueryResult<R>> {
    yield* this.inner.streamQuery(compiledQuery, chunkSize);
  }
}

class LoggingDriver implements Driver {
  constructor(private readonly inner: Driver) {}

  async init(): Promise<void> { await this.inner.init(); }
  async acquireConnection(): Promise<DatabaseConnection> {
    const conn = await this.inner.acquireConnection();
    return new LoggingConnection(conn);
  }
  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    const unwrapped = (connection as any).inner || connection;
    await this.inner.releaseConnection(unwrapped);
  }
  async beginTransaction(connection: DatabaseConnection, settings: any): Promise<void> {
    const unwrapped = (connection as any).inner || connection;
    await this.inner.beginTransaction(unwrapped, settings);
  }
  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    const unwrapped = (connection as any).inner || connection;
    await this.inner.commitTransaction(unwrapped);
  }
  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    const unwrapped = (connection as any).inner || connection;
    await this.inner.rollbackTransaction(unwrapped);
  }
  async destroy(): Promise<void> { await this.inner.destroy(); }
}

let dbInstance: Kysely<any> | null = null;
let rawPgInstance: any = null;
let schemaInitPromise: Promise<void> | null = null;

/**
 * The in-memory test engine has no sequences: the identity columns that pulled schemas declare as
 * INTEGER DEFAULT nextval('..._seq'::regclass) would get that text as their value. SERIAL does the same job.
 */
function serialDefaults(ddl: string): string {
  return ddl.replace(
    /\\b(SMALLINT|INTEGER|INT|BIGINT)(\\s+NOT\\s+NULL)?\\s+DEFAULT\\s+nextval\\(\\s*'[^']+'(?:::regclass)?\\s*\\)/gi,
    (_m, type: string, notNull?: string) =>
      (({ SMALLINT: "SMALLSERIAL", BIGINT: "BIGSERIAL" } as Record<string, string>)[type.toUpperCase()] ?? "SERIAL") + (notNull ?? ""),
  );
}

${SCHEMA_SQL_RUNTIME}

function createDbInstance(): Kysely<any> {
  const isTestMode = process.env.NODE_ENV === "test" || process.env.COM_TEST === "true";
  const dbUrl = !isTestMode ? (process.env.DATABASE_URL || process.env.POSTGRES_URL) : null;

  if (dbUrl) {
    try {
      const { Pool } = require("pg");
      const { PostgresDialect } = require("kysely");
      const baseDialect = new PostgresDialect({
        pool: new Pool({
          connectionString: dbUrl,
          max: 5,
          // A remote database costs a TCP + TLS + auth round trip per new connection: keep them warm
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 5000,
        }),
      });
      return new Kysely<any>({
        dialect: {
          createDriver: () => new LoggingDriver(baseDialect.createDriver()),
          createQueryCompiler: () => baseDialect.createQueryCompiler(),
          createAdapter: () => baseDialect.createAdapter(),
          createIntrospector: (d) => baseDialect.createIntrospector(d),
        },
      });
    } catch (err: any) {
      console.error(\`[core/runtime] DATABASE_URL is set but failed to load PostgreSQL driver (pg/kysely): \${err?.message ?? err}\`);
    }
  }

  // @pglite/core Embedded & In-Memory Database Engine
  let PGliteClass: any = null;
  // com test passes its own copy: projects do not install @pglite/core, and bun test ignores NODE_PATH
  if (process.env.COM_PGLITE_PATH) {
    try {
      const mod = require(process.env.COM_PGLITE_PATH);
      PGliteClass = mod.PGLite || mod.PGLiteNative;
    } catch {}
  }
  if (!PGliteClass) {
    try { PGliteClass = require("@pglite/core").PGLite || require("@pglite/core").PGLiteNative; } catch {}
  }
  if (!PGliteClass) {
    try { PGliteClass = require("@electric-sql/pglite").PGlite; } catch {}
  }

  if (!isTestMode && PGliteClass) {
    try {
      const fs = require("fs");
      const path = require("path");
      const dbPath = process.env.DB_PATH || "data/app.db";
      const resolvedDbPath = path.resolve(process.cwd(), dbPath);
      const parentDir = path.dirname(resolvedDbPath);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    } catch {}
  }

  const pgliteInstance = PGliteClass
    ? (isTestMode ? new PGliteClass() : new PGliteClass(process.env.DB_PATH || "data/app.db"))
    : null;
  rawPgInstance = pgliteInstance;

  async function initSchemaIfNeeded() {
    if (!pgliteInstance) return;
    const currentDir = typeof import.meta !== "undefined" && import.meta.dir ? import.meta.dir : (typeof __dirname !== "undefined" ? __dirname : process.cwd());
    const candidatePaths = [
      process.env.COM_SCHEMA_PATH,
      join(currentDir, "..", "schema.sql"),
      join(currentDir, "schema.sql"),
      join(process.cwd(), "schema.sql"),
      join(process.cwd(), "data", "schema.sql"),
      join(process.cwd(), "migrations", "00_base_schema.sql"),
      join(process.cwd(), "core", "database", "00_base_schema.sql"),
    ].filter(Boolean) as string[];

    await loadSchemaFiles({
      exec: (ddl) => pgliteInstance.exec(isTestMode ? serialDefaults(ddl) : ddl),
      schemaFiles: candidatePaths,
      migrationsDir: join(process.cwd(), "migrations"),
      fs: require("fs"),
      path: require("path"),
      onError: (file, e) => {
        console.error(\`\\n[com] Could not load \${file}: \${e?.code ? e.code + " " : ""}\${e?.message ?? e}\`);
        if (!isTestMode) return;
        // Stop the run: with tables missing, a test that expects a query to be rejected would pass. bun test
        // ignores process.exitCode, and a rejected query can be caught by the test itself.
        console.error("[com test] Stopped: the test database is incomplete. If schema.sql is out of date, run com db pull (COM Studio: Update context).\\n");
        process.exit(1);
      },
      onWarning: (file, e) => console.warn(\`[com] Skipped the rest of \${file}, schema.sql seems to include it: \${e?.message ?? e}\`),
    });
  }

  schemaInitPromise = initSchemaIfNeeded();

  class PGLiteConnection implements DatabaseConnection {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<KyselyQueryResult<R>> {
      if (schemaInitPromise) {
        await schemaInitPromise;
      }
      if (!pgliteInstance) {
        // An empty result would make every database test pass or fail for the wrong reason
        if (isTestMode) {
          throw new Error("[com test] In-memory PostgreSQL (@pglite/core) could not be loaded, so database queries cannot run. Run the tests with com test.");
        }
        return { rows: [] };
      }
      const { sql: sqlStr, parameters } = compiledQuery;
      // @pglite/core's query() returns only rows: Kysely would report 0 updated rows. query2() has the count.
      const res: any = pgliteInstance.query2
        ? await pgliteInstance.query2(sqlStr, parameters as unknown[])
        : await pgliteInstance.query(sqlStr, parameters as unknown[]);
      const rows = (Array.isArray(res?.rows) ? res.rows : (Array.isArray(res) ? res : [])) as R[];
      const numAffectedRows = res?.rowCount !== undefined ? BigInt(res.rowCount) : (res?.affectedRows !== undefined ? BigInt(res.affectedRows) : (Array.isArray(res) ? BigInt(res.length) : undefined));
      return {
        rows,
        numAffectedRows,
      };
    }
    async *streamQuery<R>(): AsyncIterableIterator<KyselyQueryResult<R>> {
      throw new Error("PGLite streamQuery not supported");
    }
  }

  class PGLiteDriver implements Driver {
    async init(): Promise<void> {
      if (schemaInitPromise) await schemaInitPromise;
    }
    async acquireConnection(): Promise<DatabaseConnection> { return new PGLiteConnection(); }
    async releaseConnection(): Promise<void> {}
    async beginTransaction(connection: DatabaseConnection): Promise<void> {
      await connection.executeQuery({ sql: "BEGIN", parameters: [], query: {} as any });
    }
    async commitTransaction(connection: DatabaseConnection): Promise<void> {
      await connection.executeQuery({ sql: "COMMIT", parameters: [], query: {} as any });
    }
    async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
      await connection.executeQuery({ sql: "ROLLBACK", parameters: [], query: {} as any });
    }
    async destroy(): Promise<void> {}
  }

  return new Kysely<any>({
    dialect: {
      createDriver: () => new LoggingDriver(new PGLiteDriver()),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (d) => new PostgresIntrospector(d),
    },
  });
}

let functionModule: any = null;
export const db = new Proxy({} as Kysely<any>, {
  get(target, prop, receiver) {
    if (prop === "fn") {
      if (!functionModule) {
        try {
          const { createFunctionModule } = require("kysely");
          functionModule = createFunctionModule();
        } catch {}
      }
      return functionModule;
    }
    if (!dbInstance) dbInstance = createDbInstance();
    const val = (dbInstance as any)[prop];
    return typeof val === "function" ? val.bind(dbInstance) : val;
  },
});

/**
 * Helper to reset/truncate tables during testing
 */
export async function truncateTables(tableNames: string[]) {
  if (rawPgInstance) {
    for (const tbl of tableNames) {
      try {
        await rawPgInstance.exec("TRUNCATE TABLE " + tbl + ";");
      } catch {
        try {
          await rawPgInstance.exec("DELETE FROM " + tbl + ";");
        } catch {}
      }
    }
  } else if (dbInstance) {
    for (const tbl of tableNames) {
      try {
        await (dbInstance as any).deleteFrom(tbl).execute();
      } catch {}
    }
  }
}

class PubSub {
  private readonly channels = new Map<string, Set<(event: string, data: any) => void>>();

  subscribe(channel: string, listener: (event: string, data: any) => void): () => void {
    if (!this.channels.has(channel)) this.channels.set(channel, new Set());
    const set = this.channels.get(channel)!;
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.channels.delete(channel);
    };
  }

  async publish(channel: string, event: string, data: any): Promise<void> {
    const set = this.channels.get(channel);
    if (!set || set.size === 0) return;
    for (const listener of set) {
      try { listener(event, data); } catch (err) { console.error("[pubsub] Error:", err); }
    }
  }

  clear(channel: string): void { this.channels.delete(channel); }
}
export const pubsub = new PubSub();

export interface UploadOptions {
  path?: string;
  filename?: string;
  acl?: "public-read" | "private";
}

export async function upload(file: any, options: UploadOptions = {}) {
  const uploadPath = options.path || "uploads";
  const name = (file && typeof file === "object" && file.name) ? file.name : "file.bin";
  const ext = name.split(".").pop() || "bin";
  const key = uploadPath + "/" + Date.now() + "-" + Math.random().toString(36).slice(2) + "." + ext;
  return {
    url: "https://cdn.myworkbeast.com/" + key,
    key,
    name,
    size: (file && file.size) || 0,
    uploadedAt: new Date().toISOString(),
  };
}

export const connections = {
  get: () => ({ status: "active", database: "connected" }),
  ping: async () => true,
};

export function json(data: any, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(JSON.stringify(data), {
    status: init.status || 200,
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
  });
}

export async function cookies() {
  const { CookieStore } = require("./headers");
  return new CookieStore();
}

export async function auth() {
  return { id: "1", name: "Admin User", email: "admin@example.com", role: "admin" };
}

export default {
  db,
  sql,
  HttpError,
  pubsub,
  upload,
  connections,
  cookies,
  json,
  auth,
  truncateTables,
};
`;
}

const HAS_CORE_INDEX = ["index.ts", "index.tsx", "index.js"];

/** The engine wrote its own runtime (`com dev`): files with more in them, which a running preview is using */
const hasEngineRuntime = (projectDir: string) => existsSync(join(projectDir, ".nata", "next", "headers.ts"));

/** `compilerOptions` of the project's tsconfig.json (comments and trailing commas allowed) */
function tsconfigOptions(projectDir: string): { baseUrl?: string; paths?: Record<string, string[]> } {
  try {
    return (Bun as any).JSONC.parse(readFileSync(join(projectDir, "tsconfig.json"), "utf-8"))?.compilerOptions ?? {};
  } catch {
    return {};
  }
}

/**
 * The runtime for `com test`, next to the one of a running preview instead of over it: replacing `.nata/core.ts`
 * and `headers.ts` made logins in the preview lose their cookies. Returns the tsconfig that maps `core` and
 * `next/headers` to it, for `bun test --tsconfig-override`; null when the project maps `core` to code of its own.
 */
export function ensureTestRuntime(projectDir: string): string | null {
  const options = tsconfigOptions(projectDir);
  const ownCore = HAS_CORE_INDEX.some((f) => existsSync(join(projectDir, "core", f)));
  if (ownCore && !options.paths?.core?.some((p) => p.includes(".nata/core"))) {
    ensureRuntimeEnvironment(projectDir, true);
    return null;
  }
  ensureRuntimeEnvironment(projectDir);
  const testDir = join(projectDir, ".nata", "test");
  mkdirSync(testDir, { recursive: true });
  writeFileSync(join(testDir, "core.ts"), generateCoreRuntimeCode());
  writeFileSync(join(testDir, "headers.ts"), HEADERS_TS);
  // `extends` does not merge `paths`: the project's own are repeated, relative to the same folder
  const base = join(projectDir, options.baseUrl ?? ".");
  const from = (path: string) => {
    const rel = relative(base, path).split(sep).join("/");
    return rel.startsWith(".") && !rel.startsWith("..") ? `./${rel}` : rel;
  };
  const hasTsconfig = existsSync(join(projectDir, "tsconfig.json"));
  const tsconfig = join(testDir, "tsconfig.json");
  writeFileSync(
    tsconfig,
    JSON.stringify(
      {
        ...(hasTsconfig ? { extends: "../../tsconfig.json" } : {}),
        compilerOptions: {
          ...(hasTsconfig ? {} : { jsx: "react-jsx" }),
          baseUrl: relative(testDir, base).split(sep).join("/"),
          paths: {
            "@/*": ["./*"],
            "~/*": ["./*"],
            ...options.paths,
            core: [from(join(testDir, "core.ts"))],
            "next/headers": [from(join(testDir, "headers.ts"))],
          },
        },
      },
      null,
      2
    )
  );
  return tsconfig;
}

const HEADERS_TS = `export class CookieStore {
  private store: Map<string, any> = (globalThis as any).__NATA_COOKIES__ || ((globalThis as any).__NATA_COOKIES__ = new Map<string, any>());
  get(name: string) {
    const val = this.store.get(name);
    return val !== undefined ? { name, value: String(val) } : undefined;
  }
  getAll(name?: string) {
    const res: Array<{ name: string; value: string }> = [];
    for (const [k, v] of this.store.entries()) {
      if (!name || k === name) res.push({ name: k, value: String(v) });
    }
    return res;
  }
  set(name: string, value: string) { this.store.set(name, value); }
  delete(name: string) { this.store.delete(name); }
}

export async function cookies() { return new CookieStore(); }
export async function headers() { return new Headers(); }
export async function draftMode() { return { isEnabled: false, enable() {}, disable() {} }; }
`;

/**
 * Ensures that the project has the canonical runtime environment:
 * - `.nata/core.ts`
 * - `.nata/headers.ts`
 * - `node_modules/core/package.json`, `index.js`, `index.d.ts`
 * - `node_modules/next/headers`, `navigation`
 *
 * What the engine wrote (`com dev`) stays, unless `overwrite`.
 */
export function ensureRuntimeEnvironment(projectDir: string, overwrite = false) {
  const nataDir = join(projectDir, ".nata");
  if (!existsSync(nataDir)) {
    mkdirSync(nataDir, { recursive: true });
  }

  // 1. Write .nata/core.ts
  const coreTsPath = join(nataDir, "core.ts");
  const write = overwrite || !hasEngineRuntime(projectDir);
  if (write || !existsSync(coreTsPath)) writeFileSync(coreTsPath, generateCoreRuntimeCode());

  // 2. Write .nata/headers.ts
  const headersPath = join(nataDir, "headers.ts");
  if (write || !existsSync(headersPath)) writeFileSync(headersPath, HEADERS_TS);

  // 3. Write the `core` package (node_modules/core, or among the store links), unless the project has
  // its own core/ (comx builds map it in tsconfig)
  if (HAS_CORE_INDEX.some((f) => existsSync(join(projectDir, "core", f)))) return;
  const nmCore = join(packagesDir(projectDir), "core");
  // Never write through a link into the shared store
  try {
    if (lstatSync(nmCore).isSymbolicLink()) return;
  } catch {}
  if (!existsSync(nmCore)) {
    mkdirSync(nmCore, { recursive: true });
  }
  const coreTs = relative(nmCore, coreTsPath).split(sep).join("/");
  writeFileSync(
    join(nmCore, "package.json"),
    JSON.stringify({
      name: "core",
      version: "1.0.0",
      main: coreTs,
      module: coreTs,
      types: coreTs,
    }, null, 2)
  );
  writeFileSync(
    join(nmCore, "index.js"),
    `module.exports = require(${JSON.stringify(coreTs)});\n`
  );
}
