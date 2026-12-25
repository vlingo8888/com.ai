/**
 * Loading `schema.sql` + `migrations/*.sql` into the embedded database, as source code for the generated
 * `.nata/core.ts`. `com dev` writes its own core.ts (compiler-rs/src/rpc.rs), which holds the same text
 * between the `<schema-sql>` markers: tests/schema-sql.test.ts checks that both copies match.
 *
 * Plain TypeScript without backticks or `${`, so it can sit inside template and Rust raw strings.
 */
export const SCHEMA_SQL_RUNTIME = String.raw`// <schema-sql>
/** schema.sql is loaded again on every start and already contains older migrations: "it exists" is expected */
function schemaAlreadyThere(e: any): boolean {
  return ["42P07", "42701", "42710", "42P06", "42723"].includes(String(e?.code)) || /already exists/i.test(String(e?.message ?? e));
}

/** A migration that renames or drops something fails like this when schema.sql already has its result */
function schemaAlreadyGone(e: any): boolean {
  return ["42703", "42P01", "42704"].includes(String(e?.code)) || /does not exist/i.test(String(e?.message ?? e));
}

/**
 * schema.sql files pulled by com 1.0.3 and older put PRIMARY KEY on every column of a composite key and
 * list tables by name, so a foreign key can point at a table created later. Both are errors in PostgreSQL
 * and would leave the database without tables. Files from newer versions are returned as they are.
 */
function repairSchemaSql(ddl: string): string {
  if (!ddl.includes("-- Auto-generated Database Schema for Com.AI.VN Project") || ddl.includes("-- Schema format: 2")) return ddl;
  const tables = new Map<string, { lines: string[]; deps: string[] }>();
  const rest = ddl.replace(/^CREATE TABLE IF NOT EXISTS "([^"\n]+)" \(\n([\s\S]*?)\n\);$/gm, (_m: string, name: string, body: string) => {
    tables.set(name, { lines: body.split("\n"), deps: [] });
    return "";
  });
  // "  col def, -- comment" -> [definition, comment]
  const split = (line: string): [string, string] => {
    const at = line.indexOf(" -- ");
    return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at)];
  };
  const pk = / PRIMARY KEY(?=( REFERENCES "[^"]+"\("[^"]+"\))?,?$)/;
  const fk = / REFERENCES "([^"]+)"\("([^"]+)"\)(?=,?$)/;
  for (const table of tables.values()) {
    const keys = table.lines.filter((l) => pk.test(split(l)[0]));
    if (keys.length > 1) {
      const names = keys.map((l) => (/^\s*("[^"]+")/.exec(l) as RegExpExecArray)[1]);
      table.lines = table.lines.map((l) => split(l)[0].replace(pk, "") + split(l)[1]);
      table.lines.unshift("  PRIMARY KEY (" + names.join(", ") + "),");
    }
    for (const line of table.lines) {
      const ref = fk.exec(split(line)[0]);
      if (ref) table.deps.push(ref[1]);
    }
  }
  const done = new Set<string>();
  const visiting = new Set<string>();
  const out: string[] = [];
  const later: string[] = [];
  const create = (name: string) => {
    const table = tables.get(name);
    if (!table || done.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const dep of table.deps) create(dep);
    // A table still being visited closes a loop: add that foreign key once every table exists
    const lines = table.lines.map((line) => {
      const [def, comment] = split(line);
      const ref = fk.exec(def);
      if (!ref || ref[1] === name || done.has(ref[1]) || !tables.has(ref[1])) return line;
      const column = (/^\s*("[^"]+")/.exec(def) as RegExpExecArray)[1];
      // Runs on every start of com dev. The name is the one PostgreSQL gives an inline REFERENCES, so a database
      // that already has this key keeps just one
      later.push(
        'DO $$ BEGIN ALTER TABLE "' + name + '" ADD CONSTRAINT "' + name + "_" + column.slice(1, -1) + '_fkey" FOREIGN KEY (' + column +
        ') REFERENCES "' + ref[1] + '"("' + ref[2] + '"); EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;',
      );
      return def.replace(fk, "") + comment;
    });
    out.push('CREATE TABLE IF NOT EXISTS "' + name + '" (\n' + lines.join("\n") + "\n);");
    visiting.delete(name);
    done.add(name);
  };
  for (const name of tables.keys()) create(name);
  return out.join("\n\n") + "\n" + rest + "\n-- Rules checked against existing rows, one per line\n" + later.join("\n");
}

/**
 * Tables of a tool live in their own schema ("diem_danh.checkins"): hand-written SQL and files from older pulls
 * create them without CREATE SCHEMA, which PostgreSQL refuses. Puts CREATE SCHEMA IF NOT EXISTS first for every
 * schema the text creates something in.
 */
function withSchemas(ddl: string): string {
  const ident = '(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))';
  const target = new RegExp(
    "\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:UNLOGGED\\s+|MATERIALIZED\\s+)?(?:TABLE|SEQUENCE|TYPE|VIEW|FUNCTION)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?" + ident + "\\s*\\.",
    "gi",
  );
  const schemas = new Set<string>();
  for (const m of ddl.matchAll(target)) {
    const name = m[1] ?? m[2];
    if (name && name.toLowerCase() !== "public" && name.toLowerCase() !== "pg_catalog") schemas.add(name);
  }
  // Already created by the text itself: a second CREATE SCHEMA IF NOT EXISTS is refused by some engine builds
  for (const m of ddl.matchAll(new RegExp("\\bCREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?" + ident, "gi"))) schemas.delete(m[1] ?? m[2]);
  if (!schemas.size) return ddl;
  return [...schemas].map((name) => 'CREATE SCHEMA IF NOT EXISTS "' + name.replace(/"/g, '""') + '";').join("\n") + "\n" + ddl;
}

/**
 * Loads the first schema file found, then the migrations in order. Whatever is not "already applied" goes
 * to onError (it may throw to stop). Returns after the last file.
 */
async function loadSchemaFiles(o: {
  exec: (sql: string) => Promise<any>;
  schemaFiles: string[];
  migrationsDir: string;
  fs: any;
  path: any;
  onError: (file: string, e: any) => void;
  onWarning: (file: string, e: any) => void;
}): Promise<void> {
  const schema = o.schemaFiles.find((f) => o.fs.existsSync(f));
  if (schema) {
    // The engine undoes a whole text when one statement fails. Rules that rows of an existing database may
    // break come after the marker, one per line, and run on their own: the tables are kept either way.
    const [tables, rules = ""] = withSchemas(repairSchemaSql(o.fs.readFileSync(schema, "utf-8"))).split("\n-- Rules checked against existing rows, one per line\n");
    for (const text of [tables, ...rules.split("\n").filter((line: string) => line.trim())]) {
      try {
        await o.exec(text);
      } catch (e: any) {
        if (!schemaAlreadyThere(e)) o.onError(schema, e);
      }
    }
  }
  if (!o.fs.existsSync(o.migrationsDir)) return;
  const files = o.fs.readdirSync(o.migrationsDir).filter((f: string) => f.endsWith(".sql") && f !== "00_base_schema.sql").sort();
  // A pulled schema.sql is newer than the migrations it includes
  const pulled = !!schema && o.path.basename(schema) !== "00_base_schema.sql";
  for (const name of files) {
    const file = o.path.join(o.migrationsDir, name);
    try {
      await o.exec(withSchemas(o.fs.readFileSync(file, "utf-8")));
    } catch (e: any) {
      if (schemaAlreadyThere(e)) continue;
      if (pulled && schemaAlreadyGone(e)) o.onWarning(file, e);
      else o.onError(file, e);
    }
  }
}
// </schema-sql>`;
