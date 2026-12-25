import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { generateSqlDdl, introspectPGLite, type ColumnMeta, type DatabaseSchema } from "../src/commands/db";
import { loadPGliteClass } from "../src/core/pglite";
import { SCHEMA_SQL_RUNTIME } from "../src/core/schema-sql";

const REPO = path.join(import.meta.dir, "..");
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "com-schema-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// The functions as .nata/core.ts gets them
const js = new Bun.Transpiler({ loader: "ts" }).transformSync(SCHEMA_SQL_RUNTIME + "\nglobalThis.__schemaSql = { repairSchemaSql, loadSchemaFiles };");
new Function(js)();
const runtime = (globalThis as any).__schemaSql;

// COM_PGLITE_PATH: try another build of the engine
const PGlite: any = process.env.COM_PGLITE_PATH ? require(process.env.COM_PGLITE_PATH).PGLite : loadPGliteClass(REPO);
const codeOf = async (db: any, text: string): Promise<string> => {
  try {
    await db.query(text);
    return "ACCEPTED";
  } catch (e: any) {
    return String(e?.code ?? e?.message);
  }
};
const rowsOf = async (db: any, text: string): Promise<any[]> => {
  const res = await db.query(text);
  return Array.isArray(res) ? res : (res?.rows ?? []);
};
const strict = await (async () => {
  const db = new PGlite();
  await db.exec("CREATE TABLE strict_check (id INTEGER PRIMARY KEY)");
  await db.query("INSERT INTO strict_check (id) VALUES (1)");
  return (await codeOf(db, "INSERT INTO strict_check (id) VALUES (1)")) !== "ACCEPTED";
})();

const col = (name: string, more: Partial<ColumnMeta> = {}): ColumnMeta => ({
  name, dataType: "integer", udtName: "int4", isNullable: false, columnDefault: null, comment: null, isPrimaryKey: false, ...more,
});

describe("schema.sql generator", () => {
  it("writes one key for a composite primary key and creates referenced tables first", () => {
    const schema: DatabaseSchema = {
      introspectedAt: "x",
      tables: [
        { name: "a_items", comment: null, columns: [col("order_id", { isPrimaryKey: true, foreignKey: { foreignTable: "z_orders", foreignColumn: "id" } }), col("n", { isPrimaryKey: true })] },
        { name: "z_orders", comment: null, columns: [col("id", { isPrimaryKey: true })] },
      ],
    };
    const ddl = generateSqlDdl(schema);
    expect(ddl.match(/PRIMARY KEY/g)).toHaveLength(2);
    expect(ddl).toContain('PRIMARY KEY ("order_id", "n")');
    expect(ddl.indexOf('EXISTS "z_orders"')).toBeLessThan(ddl.indexOf('EXISTS "a_items"'));
  });

  it("adds foreign keys that form a loop after every table", () => {
    const fk = (foreignTable: string) => col("other", { isNullable: true, foreignKey: { foreignTable, foreignColumn: "id" } });
    const id = col("id", { isPrimaryKey: true });
    const ddl = generateSqlDdl({
      introspectedAt: "x",
      tables: [{ name: "a", comment: null, columns: [id, fk("b")] }, { name: "b", comment: null, columns: [id, fk("a")] }],
    });
    expect(ddl.match(/ALTER TABLE/g)).toHaveLength(1);
    expect(ddl.indexOf("ALTER TABLE")).toBeGreaterThan(ddl.lastIndexOf("CREATE TABLE"));
  });

  it.skipIf(!strict)("keeps every rule of the real database, and loads twice", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "schema.sql"),
      `CREATE TYPE order_status AS ENUM ('new', 'it''s paid');
       CREATE TABLE z_users (id SERIAL PRIMARY KEY, username TEXT NOT NULL CONSTRAINT users_username_key UNIQUE, email TEXT);
       CREATE UNIQUE INDEX users_email_lower ON z_users (lower(email));
       CREATE TABLE products (id INTEGER PRIMARY KEY, stock INTEGER NOT NULL CHECK (stock >= 0));
       CREATE TABLE a_orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES z_users(id) ON DELETE CASCADE, status order_status);
       CREATE TABLE a_items (order_id INTEGER REFERENCES a_orders(id), line INTEGER, PRIMARY KEY (order_id, line));`,
    );
    const schema = await withEngine(() => introspectPGLite(dir));
    const ddl = generateSqlDdl(schema);

    const db = new PGlite();
    await db.exec(ddl);
    await db.exec(ddl);
    expect(await codeOf(db, "INSERT INTO z_users (id, username, email) VALUES (1, 'an', 'An@x.vn')")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO z_users (id, username) VALUES (2, 'an')")).toBe("23505");
    expect(await codeOf(db, "INSERT INTO z_users (id, username, email) VALUES (3, 'b', 'an@x.vn')")).toBe("23505");
    expect(await codeOf(db, "INSERT INTO z_users (id, username) VALUES (4, NULL)")).toBe("23502");
    expect(await codeOf(db, "INSERT INTO products VALUES (1, -1)")).toBe("23514");
    expect(await codeOf(db, "INSERT INTO a_orders VALUES (1, 99, 'new')")).toBe("23503");
    expect(await codeOf(db, "INSERT INTO a_orders VALUES (1, 1, 'wrong')")).toBe("22P02");
    expect(await codeOf(db, "INSERT INTO a_orders VALUES (1, 1, 'it''s paid')")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO a_items VALUES (1, 1)")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO a_items VALUES (1, 2)")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO a_items VALUES (1, 2)")).toBe("23505");
    expect(ddl).toContain("ON DELETE CASCADE");
  });
});

/** @pglite/core 1.0.0 on npm has no CREATE SCHEMA; the engine in ../pglite (cloud databases) has it */
const engineHasSchemas = await (async () => {
  try {
    await new PGlite().exec("CREATE SCHEMA IF NOT EXISTS probe");
    return true;
  } catch {
    return false;
  }
})();
if (!engineHasSchemas) console.warn("[schema-sql.test] engine without CREATE SCHEMA: tool schema tests skipped (COM_PGLITE_PATH=../pglite to run them)");

describe.skipIf(!engineHasSchemas)("schema.sql of a tool's own schema", () => {
  it("pulls tables outside public as schema.table and loads them again", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "schema.sql"),
      `CREATE TABLE notes (id SERIAL PRIMARY KEY, text TEXT);
       CREATE SCHEMA diem_danh;
       CREATE TABLE diem_danh.staff (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE);
       CREATE TABLE diem_danh.checkins (id SERIAL PRIMARY KEY, staff_id INTEGER REFERENCES diem_danh.staff(id), day DATE NOT NULL, UNIQUE (staff_id, day));`,
    );
    const schema = await withEngine(() => introspectPGLite(dir));
    expect(schema.tables.map((t) => t.name).sort()).toEqual(["diem_danh.checkins", "diem_danh.staff", "notes"]);
    const ddl = generateSqlDdl(schema);
    expect(ddl).toContain('CREATE SCHEMA IF NOT EXISTS "diem_danh";');
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS diem_danh.checkins (");
    expect(ddl).not.toContain("__q");
    expect(ddl).toContain("REFERENCES diem_danh.staff(id)");

    const db = new PGlite();
    await db.exec(ddl);
    await db.exec(ddl);
    expect(await codeOf(db, "INSERT INTO diem_danh.staff (id, name) VALUES (1, 'An')")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO diem_danh.staff (id, name) VALUES (2, 'An')")).not.toBe("ACCEPTED"); // 23505
    expect(await codeOf(db, "INSERT INTO diem_danh.checkins (staff_id, day) VALUES (1, '2026-12-16')")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO diem_danh.checkins (staff_id, day) VALUES (1, '2026-12-16')")).not.toBe("ACCEPTED"); // 23505
    expect(await codeOf(db, "INSERT INTO diem_danh.checkins (staff_id, day) VALUES (9, '2026-12-17')")).not.toBe("ACCEPTED"); // 23503
  });

  it("creates the schema when hand-written SQL forgot it", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "migrations"));
    writeFileSync(path.join(dir, "schema.sql"), "CREATE TABLE IF NOT EXISTS diem_danh.staff (id SERIAL PRIMARY KEY, name TEXT);");
    writeFileSync(path.join(dir, "migrations", "01_more.sql"), "CREATE TABLE IF NOT EXISTS kho.items (id INTEGER PRIMARY KEY);");
    const db = new PGlite();
    const errors: string[] = [];
    await runtime.loadSchemaFiles({
      exec: (text: string) => db.exec(text),
      schemaFiles: [path.join(dir, "schema.sql")],
      migrationsDir: path.join(dir, "migrations"),
      fs,
      path,
      onError: (file: string, e: any) => errors.push(path.basename(file) + ": " + (e?.message ?? e)),
      onWarning: () => {},
    });
    expect(errors).toEqual([]);
    expect(await codeOf(db, "INSERT INTO diem_danh.staff (name) VALUES ('An')")).toBe("ACCEPTED");
    expect(await codeOf(db, "INSERT INTO kho.items VALUES (1)")).toBe("ACCEPTED");
  });
});

/** introspectPGLite loads the engine of the project: point it at the one under test */
async function withEngine<T>(run: () => Promise<T>): Promise<T> {
  if (!process.env.COM_PGLITE_PATH) return run();
  const { mock } = await import("bun:test");
  const real = { ...(await import("../src/core/pglite")) };
  mock.module("../src/core/pglite", () => ({ ...real, loadPGliteClass: () => PGlite }));
  try {
    return await run();
  } finally {
    mock.module("../src/core/pglite", () => real);
  }
}

const OLD_SCHEMA = `-- Auto-generated Database Schema for Com.AI.VN Project
CREATE TABLE IF NOT EXISTS "a_items" (
  "order_id" INTEGER PRIMARY KEY REFERENCES "z_orders"("id"), -- 🔑 PK | 🔗 FK -> z_orders.id
  "line" INTEGER PRIMARY KEY, -- 🔑 PK
  "note" TEXT DEFAULT 'x' -- not a PRIMARY KEY
);

COMMENT ON TABLE "a_items" IS 'Items';

CREATE TABLE IF NOT EXISTS "loop_a" (
  "id" INTEGER PRIMARY KEY, -- 🔑 PK
  "b" INTEGER REFERENCES "loop_b"("id") -- 🔗 FK -> loop_b.id
);

CREATE TABLE IF NOT EXISTS "loop_b" (
  "id" INTEGER PRIMARY KEY, -- 🔑 PK
  "a" INTEGER REFERENCES "loop_a"("id") -- 🔗 FK -> loop_a.id
);

CREATE TABLE IF NOT EXISTS "z_orders" (
  "id" INTEGER PRIMARY KEY -- 🔑 PK
);
`;

describe("schema.sql loader", () => {
  it("is the same code in com test and com dev", () => {
    const rust = readFileSync(path.join(REPO, "compiler-rs/src/rpc.rs"), "utf-8");
    const start = rust.indexOf("// <schema-sql>");
    const end = rust.indexOf("// </schema-sql>") + "// </schema-sql>".length;
    expect(rust.slice(start, end)).toBe(SCHEMA_SQL_RUNTIME);
  });

  it("repairs old pulled files and leaves the others alone", () => {
    const fixed: string = runtime.repairSchemaSql(OLD_SCHEMA);
    expect(fixed).toContain('PRIMARY KEY ("order_id", "line"),');
    expect(fixed).toContain("-- not a PRIMARY KEY");
    expect(fixed.indexOf('EXISTS "z_orders"')).toBeLessThan(fixed.indexOf('EXISTS "a_items"'));
    expect(fixed.indexOf("COMMENT ON TABLE")).toBeGreaterThan(fixed.indexOf('EXISTS "a_items"'));
    expect(fixed.match(/ALTER TABLE/g)).toHaveLength(1);

    const own = 'CREATE TABLE IF NOT EXISTS "a" (\n  "id" INTEGER PRIMARY KEY\n);';
    expect(runtime.repairSchemaSql(own)).toBe(own);
    const current = generateSqlDdl({ introspectedAt: "x", tables: [{ name: "a", comment: null, columns: [col("id", { isPrimaryKey: true })] }] });
    expect(runtime.repairSchemaSql(current)).toBe(current);
  });

  it.skipIf(!strict)("loads a repaired old file", async () => {
    const db = new PGlite();
    await db.exec(runtime.repairSchemaSql(OLD_SCHEMA));
    expect(await codeOf(db, "INSERT INTO a_items (order_id, line) VALUES (1, 1)")).toBe("23503");
    expect(await codeOf(db, "INSERT INTO loop_a VALUES (1, 5)")).toBe("23503");
    expect(await codeOf(db, "INSERT INTO loop_b VALUES (1, 5)")).toBe("23503");
  });

  // com dev loads schema.sql into the same database on every start
  it.skipIf(!strict)("never adds the same foreign key twice, also to a database made by the old file", async () => {
    const keys = async (db: any) => (await rowsOf(db, "SELECT conname FROM pg_constraint WHERE contype = 'f' ORDER BY 1")).length;
    const db = new PGlite();
    for (let i = 0; i < 3; i++) await db.exec(runtime.repairSchemaSql(OLD_SCHEMA));
    expect(await keys(db)).toBe(3);

    const id = col("id", { isPrimaryKey: true });
    const fk = (foreignTable: string) => col("other", { isNullable: true, foreignKey: { foreignTable, foreignColumn: "id" } });
    const ddl = generateSqlDdl({
      introspectedAt: "x",
      tables: [{ name: "a", comment: null, columns: [id, fk("b")] }, { name: "b", comment: null, columns: [id, fk("a")] }],
    });
    const existing = new PGlite();
    await existing.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY, other INTEGER); CREATE TABLE b (id INTEGER PRIMARY KEY, other INTEGER REFERENCES a(id));
      ALTER TABLE a ADD FOREIGN KEY (other) REFERENCES b(id);`);
    for (let i = 0; i < 3; i++) await existing.exec(ddl);
    expect(await keys(existing)).toBe(2);
  });

  it.skipIf(!strict)("keeps existing rows that break a new rule, and still creates every table", async () => {
    const db = new PGlite();
    await db.exec("CREATE TABLE a_users (id INTEGER, email TEXT); INSERT INTO a_users VALUES (1, 'x'), (1, 'x'), (2, NULL);");
    const ddl = generateSqlDdl({
      introspectedAt: "x",
      tables: [
        {
          name: "a_users", comment: null, columns: [col("id", { isPrimaryKey: true }), col("email", { dataType: "text", udtName: "text" })],
          constraints: [{ name: "a_users_pkey", type: "p", definition: "PRIMARY KEY (id)" }],
          uniqueIndexes: ["CREATE UNIQUE INDEX IF NOT EXISTS a_users_email ON a_users (email)"],
        },
        { name: "z_new", comment: null, columns: [col("id", { isPrimaryKey: true })] },
      ],
    });
    const dir = tempDir();
    writeFileSync(path.join(dir, "schema.sql"), ddl);
    const errors: string[] = [];
    const load = () =>
      runtime.loadSchemaFiles({
        exec: (text: string) => db.exec(text),
        schemaFiles: [path.join(dir, "schema.sql")],
        migrationsDir: path.join(dir, "migrations"),
        fs,
        path,
        onError: (_file: string, e: any) => errors.push(String(e.code)),
        onWarning: () => {},
      });
    await load();
    await load();
    expect(errors).toEqual(["23505", "23505"]);
    expect(await rowsOf(db, "SELECT * FROM a_users")).toHaveLength(3);
    expect(await codeOf(db, "INSERT INTO z_new VALUES (1)")).toBe("ACCEPTED");
  });

  it("ignores applied migrations and reports real errors", async () => {
    const load = async (schemaName: string | null) => {
      const dir = tempDir();
      mkdirSync(path.join(dir, "migrations"));
      const migrations = { "01_exists.sql": "42P07", "02_renamed.sql": "42703", "03_typo.sql": "42601", "04_next.sql": "" };
      for (const name of Object.keys(migrations)) writeFileSync(path.join(dir, "migrations", name), name);
      const schema = path.join(dir, schemaName ?? "none.sql");
      if (schemaName) writeFileSync(schema, "schema");
      const ran: string[] = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      await runtime.loadSchemaFiles({
        exec: async (text: string) => {
          ran.push(text);
          const code = (migrations as Record<string, string>)[text];
          if (code) throw Object.assign(new Error(text), { code });
        },
        schemaFiles: [schema],
        migrationsDir: path.join(dir, "migrations"),
        fs,
        path,
        onError: (file: string) => errors.push(path.basename(file)),
        onWarning: (file: string) => warnings.push(path.basename(file)),
      });
      return { ran: ran.length, errors, warnings };
    };
    expect(await load("schema.sql")).toEqual({ ran: 5, errors: ["03_typo.sql"], warnings: ["02_renamed.sql"] });
    // Nothing was pulled: a missing column is a mistake in the migrations
    expect(await load(null)).toEqual({ ran: 4, errors: ["02_renamed.sql", "03_typo.sql"], warnings: [] });
  });
});

describe("com test", () => {
  const run = async (schema: string, test?: string) => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t", private: true, dependencies: { kysely: "*" } }));
    writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { core: ["./.nata/core.ts"] } } }));
    writeFileSync(path.join(dir, "schema.sql"), schema);
    writeFileSync(
      path.join(dir, "a.test.ts"),
      test ??
        `import { expect, it } from "bun:test";
       import { db, sql } from "core";
       it("expects a rejected query", async () => {
         let rejected = false;
         try { await sql.raw("THIS IS NOT SQL").execute(db); } catch { rejected = true; }
         expect(rejected).toBe(true);
       });`,
    );
    const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
    delete env.DATABASE_URL;
    const proc = Bun.spawn([process.execPath, path.join(REPO, "bin/cli.ts"), "test"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    return { code: await proc.exited, output };
  };

  it("stops with the reason when schema.sql cannot be loaded, even if the test expects an error", async () => {
    const { code, output } = await run("CREATE TABLE items (id INTEGER PRIMARY KEY);\nCREAT TABLE broken (id INTEGER);");
    expect(output).toContain("schema.sql");
    expect(output).toContain("Stopped: the test database is incomplete");
    expect(code).not.toBe(0);
  }, 60_000);

  it("tells Kysely how many rows changed", async () => {
    const { code, output } = await run(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, n INTEGER);",
      `import { expect, it } from "bun:test";
       import { db } from "core";
       it("counts", async () => {
         await db.insertInto("items").values([{ id: 1, n: 1 }, { id: 2, n: 1 }]).execute();
         expect((await db.updateTable("items").set({ n: 2 }).executeTakeFirst()).numUpdatedRows).toBe(2n);
         expect((await db.updateTable("items").set({ n: 3 }).where("id", "=", 99).executeTakeFirst()).numUpdatedRows).toBe(0n);
         expect((await db.deleteFrom("items").where("id", "=", 1).executeTakeFirst()).numDeletedRows).toBe(1n);
         expect(await db.selectFrom("items").selectAll().execute()).toEqual([{ id: 2, n: 2 }]);
         expect(await db.updateTable("items").set({ n: 4 }).returning("n").execute()).toEqual([{ n: 4 }]);
       });`,
    );
    expect(output).not.toContain("(fail)");
    expect(code).toBe(0);
  }, 60_000);

  it("runs normally with a valid schema.sql", async () => {
    const { code, output } = await run("CREATE TABLE items (id INTEGER PRIMARY KEY);");
    expect(output).not.toContain("Could not load");
    expect(code).toBe(0);
  }, 60_000);
});
