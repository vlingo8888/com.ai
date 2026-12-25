import { existsSync, readFileSync, rmSync, rmdirSync } from "fs";
import { join } from "path";
import { SERVER_PACKAGES } from "../core/server-code";

const packageList = (names: string[]) => `only ${names.map((name) => `\`${name}\``).join(", ")} exist there.`;
const AI_PACKAGES = ["openai", "@anthropic-ai/sdk", "@google/genai"];
const PACKAGE_LIMITS = `${packageList(SERVER_PACKAGES)} Call other services (Stripe, email) with \`fetch\`. AI: use one of the last three on the server, never in a page. A function has 15 seconds to answer: for a chat or a long text, return a streamed \`Response\` from \`app/api/<name>/route.ts\`.`;
const SERVER_PACKAGE_RULE = `npm packages in server code: ${PACKAGE_LIMITS}`;

const SECRETS_RULE =
  "Secret keys: read them with `process.env.NAME` in server code only. Never hard-code a key or ask for it in chat. `.env` files are for the preview on this computer; the user adds each key to the app's secrets before publishing.";

/**
 * Parts of the guide that were wrong or missing in earlier versions: [old, new]. AGENTS.md of an existing
 * project is kept as it is (the user may have edited it), only these exact texts are replaced.
 */
const GUIDE_FIXES: Array<[string, string]> = [
  [
    `├── .env                  # Environment configuration (DATABASE_URL, etc.)`,
    `├── .env                  # Preview on this computer only (see 2.E)`,
  ],
  [`import { db, sql, HttpError, cookies, upload, auth } from "core";`, `import { db, sql, HttpError, upload, auth } from "core";`],
  [
    `### C. Server-side Cookies (\`cookies\`)
\`\`\`typescript
import { cookies } from "core";`,
    `### C. Server-side Cookies (\`cookies\`)
\`\`\`typescript
import { cookies } from "next/headers"; // not from "core"`,
  ],
  [
    `const result = await upload(file, { folder: "news_thumbnails" });
// result = { url: "https://...", key: "news_thumbnails/...", size: 1024 }
\`\`\`
`,
    `const result = await upload(file, { path: "news_thumbnails" });
// result = { url: "https://...", key: "news_thumbnails/...", size: 1024 }
\`\`\`
Files uploaded in the preview stay on this computer: their URLs do not work in the published app. Images that belong to the app go in \`public/\`.
Sending a form or a file from a page to a function: pass a \`FormData\`, or the file as its own argument (\`save(data, file)\`). In one object that also holds a \`File\`, the other values arrive as text and a list of one file arrives as that file.

### E. What a published app does not do (the preview hides it)
- **Pages run in the visitor's browser.** Server code works only in \`modules/\` and \`functions/\`, webhooks in \`app/api/**/route.ts\`. Never put a \`"use server"\` file anywhere else.
- **\`middleware.ts\` and \`proxy.ts\` do not run.** Check the user's permission inside every server function.
- **\`process.env\` is empty in pages**, except \`NEXT_PUBLIC_*\`. ${SECRETS_RULE}
- **${SERVER_PACKAGE_RULE.replace(":", ":**")}
- **\`auth()\` is the platform account**, always an admin in the preview and 401 for visitors. Customers and staff of the app need their own login: a session kept with \`cookies\`.
`,
  ],
  // Before the AI packages were on the server
  [`${packageList(SERVER_PACKAGES.filter((name) => !AI_PACKAGES.includes(name)))} Call other services (OpenAI, Stripe, email) with \`fetch\`.`, PACKAGE_LIMITS],
];

/**
 * Generates AGENTS.md documentation for AI coding assistants (Antigravity, Cursor, Copilot, Claude)
 * explaining the project architecture, `core` package, `modules` backend domain structure,
 * `features` frontend clean architecture, and best coding practices.
 */
export function generateAgentsGuide(viewName: string, viewId: number | string): string {
  return `# Clean Architecture & AI Coding Guidelines

> **Project:** ${viewName} (View #${viewId})  
> **Framework:** Com.AI.VN High-Performance App Router & Fullstack Engine (Next.js Compatible)

---

## 🚨 0. CRITICAL INVIOLABLE MANDATES FOR AI AGENTS (READ FIRST)

As an AI coding assistant working on this repository, you **MUST STRICTLY FOLLOW** these rules without exception:

1. **NO AD-HOC DATABASE CLIENTS**: NEVER install or instantiate \`pg\`, \`postgres\`, \`prisma\`, \`drizzle\`, or manual database connections. ALWAYS use \`import { db, sql, HttpError, truncateTables } from "core"\`.
2. **CLEAN ARCHITECTURE SEPARATION**:
   - Backend queries and domain business logic **MUST ALWAYS** live in \`modules/<domain>/\`.
   - Feature UI components, state dialogs, forms, and hooks **MUST ALWAYS** live in \`features/<feature>/\`.
   - Generic reusable UI primitives (Button, Input, Dialog, Table) **MUST ALWAYS** live in \`components/ui/\`.
   - App Router routes (\`app/[route]/page.tsx\`) **MUST REMAIN THIN**; only import and compose features and modules.
3. **ZERO-MOCK TESTING MANDATE**:
   - When running tests via \`com test\` (or \`bun test\`), \`core\` automatically activates an **in-memory PostgreSQL engine (@pglite/core)** and auto-loads \`schema.sql\`.
   - **DO NOT create manual mocks for database queries or Server Actions!** Import real Server Actions and use-cases directly in your test suites.
   - Colocate tests: place \`*.test.ts\` directly next to the use-case or action being tested.
4. **TYPE ACCURACY**: Reference \`types/db.d.ts\` and \`schema.sql\` for exact column names, nullability, and relations.

---

## 1. Directory Structure & Clean Architecture Overview

The codebase is strictly separated into **4 architectural layers**:

\`\`\`
├── app/                  # 1. Routing & Composition Layer (Next.js App Router)
│   ├── layout.tsx        # Root layout (Html, Body, Providers, CSS imports)
│   ├── page.tsx          # Home page
│   ├── globals.css       # Global styles (Tailwind CSS v4 & theme variables)
│   └── (dashboard)/...   # Route groups & page compositions
│
├── features/             # 2. Frontend Clean Architecture (Feature-Driven UI & State)
│   └── <feature_name>/   # E.g. news, payroll, products, auth
│       ├── ui/           # Feature UI components, Dialogs, Forms, Tables, Cards
│       ├── hooks/        # Custom React hooks (useNews, usePayrollFilter, etc.)
│       ├── model/        # UI view models, state types, form schemas
│       └── index.ts      # Public feature barrel export
│
├── modules/              # 3. Backend Clean Architecture (Domain Logic & Database)
│   └── <domain_name>/    # E.g. news, payroll, products, auth
│       ├── domain/       # Entity types, interfaces, Zod validation schemas
│       ├── use-cases/    # Pure business logic & Kysely database queries
│       ├── presentation/ # Server Actions & Controller endpoints
│       └── index.ts      # Exported Server Actions for frontend consumption
│
├── types/                # TypeScript global type definitions
│   └── db.d.ts           # Auto-generated Kysely Database Schema types (run \`com db pull\`)
├── schema.sql            # Auto-generated database DDL schema for AI context
├── components/           # 4. Shared UI Design System Primitives
│   └── ui/               # Generic reusable components (Button, Dialog, Input, Table, DatePicker)
├── lib/                  # Shared utilities (cn, date formatters, math helpers)
├── public/               # Static assets (images, icons, fonts)
${GUIDE_FIXES[0][1]}
└── AGENTS.md             # This AI architecture & coding guide
\`\`\`

---

## 2. The Canonical \`core\` Module (\`import ... from "core"\`)

The project provides a built-in, type-safe \`core\` backend module. Always import server utilities from \`"core"\`:

\`\`\`typescript
${GUIDE_FIXES[1][1]}
\`\`\`

### A. Database Queries with Kysely (\`db\`)
\`db\` is a fully-typed Kysely query builder instance connected to PostgreSQL / PGlite:

\`\`\`typescript
import { db } from "core";

// 1. Select queries
export async function getNewsList() {
  return await db
    .selectFrom("news")
    .selectAll()
    .where("status", "=", "published")
    .orderBy("created_at", "desc")
    .execute();
}

// 2. Insert queries
export async function createNews(data: { title: string; content: string; author_id: number }) {
  return await db
    .insertInto("news")
    .values({
      title: data.title,
      content: data.content,
      author_id: data.author_id,
      created_at: new Date().toISOString(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// 3. Update queries
export async function updateNews(id: number, data: Partial<{ title: string; content: string; status: string }>) {
  return await db
    .updateTable("news")
    .set(data)
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirst();
}

// 4. Raw SQL with parameter binding
import { sql } from "core";
const result = await sql\`SELECT COUNT(*) as total FROM news WHERE status = 'published'\`.execute(db);
\`\`\`

### B. Standard HTTP Errors (\`HttpError\`)
Throw typed HTTP errors in actions and services for automatic status code handling:

\`\`\`typescript
import { HttpError } from "core";

if (!user) throw HttpError.notFound("User not found");
if (!isAdmin) throw HttpError.forbidden("Access denied");
if (isDuplicate) throw HttpError.conflict("Slug already exists");
if (invalidInput) throw HttpError.badRequest("Validation failed");
\`\`\`

${GUIDE_FIXES[2][1]}

const cookieStore = await cookies();
const token = cookieStore.get("session_token")?.value;
cookieStore.set("session_token", "jwt_value", { httpOnly: true, path: "/" });
cookieStore.delete("session_token");
\`\`\`

### D. File Uploads (\`upload\`)
\`\`\`typescript
import { upload } from "core";

${GUIDE_FIXES[3][1]}
---

<!-- DATABASE_SCHEMA_START -->
## 3. Database Schema Overview (Live Synced)

> **Database Types:** \`types/db.d.ts\` | **Schema DDL:** \`schema.sql\`  
> AI coding assistants should reference \`types/db.d.ts\` for exact table interfaces and column types when writing database queries.  
> Run \`com db pull\` to refresh this section and update TypeScript definitions whenever database migrations occur.
<!-- DATABASE_SCHEMA_END -->

---

## 4. Backend Clean Architecture (\`modules/<domain>/\`)

All database operations and business logic MUST live inside \`modules/<domain>/\`.

### Example Structure: \`modules/news/\`
\`\`\`
modules/news/
├── domain/
│   └── news.types.ts           # Interfaces & Zod validation schemas
├── use-cases/
│   ├── get-news.use-case.ts    # Read operations & filters
│   └── create-news.use-case.ts # Write operations & business rules
└── index.ts                    # Public Server Actions exported to frontend
\`\`\`

### Example Code: \`modules/news/index.ts\`
\`\`\`typescript
"use server";

import { db, HttpError } from "core";

export interface CreateNewsInput {
  title: string;
  content: string;
  category?: string;
}

export async function getNewsListAction() {
  return await db.selectFrom("news").selectAll().orderBy("created_at", "desc").execute();
}

export async function createNewsAction(input: CreateNewsInput) {
  if (!input.title || input.title.trim().length === 0) {
    throw HttpError.badRequest("Title is required");
  }

  return await db
    .insertInto("news")
    .values({
      title: input.title,
      content: input.content || "",
      category: input.category || "General",
      created_at: new Date().toISOString(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
\`\`\`

---

## 4. Frontend Clean Architecture (\`features/<feature>/\`)

All feature-specific UI, dialogs, forms, tables, and custom hooks MUST live inside \`features/<feature>/\`.

### Example Structure: \`features/news/\`
\`\`\`
features/news/
├── ui/
│   ├── NewsTable.tsx           # Table display of news items
│   ├── NewsFormDialog.tsx      # Modal create/edit dialog with form inputs
│   └── NewsCard.tsx            # Card component for grid view
├── hooks/
│   └── useNews.ts              # Custom hook handling loading, optimistic state, and refresh
├── model/
│   └── news-form.schema.ts     # Client form validation types
└── index.ts                    # Feature barrel export
\`\`\`

### Example Code: \`features/news/ui/NewsFormDialog.tsx\`
\`\`\`tsx
"use client";

import { useState, useTransition } from "react";
import { createNewsAction } from "@/modules/news";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface NewsFormDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export function NewsFormDialog({ isOpen, onClose, onSuccess }: NewsFormDialogProps) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    startTransition(async () => {
      try {
        await createNewsAction({ title, content });
        setTitle("");
        setContent("");
        onSuccess?.();
        onClose();
      } catch (err: any) {
        setError(err.message || "Failed to create news");
      }
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <form onSubmit={handleSubmit} className="w-full max-w-md rounded-xl bg-card p-6 shadow-xl border">
        <h2 className="text-lg font-bold text-card-foreground mb-4">Create News Article</h2>
        {error && <div className="mb-3 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}
        <div className="space-y-4">
          <Input placeholder="Article Title" value={title} onChange={(e) => setTitle(e.target.value)} required />
          <textarea
            placeholder="Content"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className="w-full rounded-lg border bg-background p-3 text-sm"
            rows={4}
          />
        </div>
        <div className="mt-6 flex justify-end gap-3">
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>Cancel</Button>
          <Button type="submit" disabled={isPending}>{isPending ? "Saving..." : "Create News"}</Button>
        </div>
      </form>
    </div>
  );
}
\`\`\`

### Example Code: \`features/news/index.ts\`
\`\`\`typescript
export { NewsTable } from "./ui/NewsTable";
export { NewsFormDialog } from "./ui/NewsFormDialog";
export { NewsCard } from "./ui/NewsCard";
export { useNews } from "./hooks/useNews";
\`\`\`

---

## 5. Page Composition in App Router (\`app/\`)

Pages in \`app/\` should be **thin composition layers** that assemble features together:

### Example: \`app/dashboard/news/page.tsx\`
\`\`\`tsx
import { getNewsListAction } from "@/modules/news";
import { NewsTable, NewsFormDialog } from "@/features/news";

export default async function NewsManagementPage() {
  const initialNews = await getNewsListAction();

  return (
    <div className="container mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">News Management</h1>
          <p className="text-muted-foreground text-sm">Create and manage published articles</p>
        </div>
      </div>

      {/* Feature UI table */}
      <NewsTable initialData={initialNews} />
    </div>
  );
}
\`\`\`

---

## 6. Zalo Mini App (ZMP) Guidelines

If the project includes \`zmp-sdk\` or is executed in Zalo Mini App mode (\`com dev --target zalo\`):
- Import ZMP APIs from \`"zmp-sdk"\` or \`"zmp-sdk/apis"\`:
  \`\`\`typescript
  import { getUserInfo, getPhoneNumber } from "zmp-sdk/apis";
  \`\`\`
- The dev engine automatically provides mock data for native ZMP APIs during local browser development.
- \`nativeStorage\` takes plain string arguments, never an object: \`nativeStorage.getItem("token")\`, \`nativeStorage.setItem("token", value)\`, \`nativeStorage.removeItem("token")\`. Passing \`{ key: "token" }\` throws, and a surrounding \`try/catch\` hides it.
- Inside Zalo, cookies may not persist (e.g. \`com dev\` over a tunnel): store the login token with \`nativeStorage\` as well, and read it back when the cookie is missing.
- Package for deployment via \`com build --target zalo\` to generate \`dist/\` with \`app-config.json\`.

---

## 7. Unit, Integration & Component Testing Standards

The project uses the built-in **Bun Test Runner** via \`com test\` (alias \`com t\`). All test files MUST follow the conventions below:

### A. File Naming & Location Conventions (Colocated Tests)
- Place test files directly next to the files they test (e.g. \`calculate-salary.use-case.test.ts\` next to \`calculate-salary.use-case.ts\`).
- Test files must end with \`*.test.ts\`, \`*.test.tsx\`, \`*.spec.ts\`, or \`*.spec.tsx\`.
- Shared integration or end-to-end suites live in \`tests/\` (e.g. \`tests/db.test.ts\`).

### B. Backend Domain & Use-Case Unit Tests (\`modules/<domain>/use-cases/*.test.ts\`)
Test business logic, calculations, and validation rules in isolation without database dependencies:

\`\`\`typescript
import { describe, it, expect } from "bun:test";
import { calculateNetSalary } from "./calculate-salary.use-case";

describe("Payroll Domain: calculateNetSalary", () => {
  it("calculates net salary after social insurance (10.5%) and tax deductions", () => {
    const result = calculateNetSalary({ grossSalary: 20_000_000, dependents: 1 });
    expect(result.netSalary).toBeGreaterThan(0);
    expect(result.insurance).toBe(2_100_000);
  });

  it("throws HttpError.badRequest if gross salary is negative", () => {
    expect(() => calculateNetSalary({ grossSalary: -5000 })).toThrow();
  });
});
\`\`\`

### C. Server Actions & Database Integration Tests (\`modules/<domain>/presentation/*.test.ts\`)
When running \`com test\` (or \`bun test\`), \`core\` **automatically activates an In-Memory PostgreSQL Database Engine (\`@pglite/core\`)** and auto-loads \`schema.sql\`. You can **import real Server Actions & use-cases directly** without writing manual database mocks! Real PostgreSQL queries, triggers, autoincrement IDs, constraints, and defaults execute in RAM at sub-millisecond speed:

\`\`\`typescript
import { describe, it, expect, beforeEach } from "bun:test";
import { db, truncateTables, HttpError } from "core";
import { createNewsAction, getNewsListAction } from "../index";

describe("News Server Actions (Real In-Memory DB)", () => {
  beforeEach(async () => {
    // Clean up test data before each test run
    await truncateTables(["news"]);
  });

  it("creates a new article in in-memory database with real autoincrement ID", async () => {
    const post = await createNewsAction({
      title: "[TEST] Release v2.0",
      content: "Full changelog details...",
      category: "Announcements",
    });

    expect(post).toBeDefined();
    expect(post.id).toBeTypeOf("number");
    expect(post.title).toBe("[TEST] Release v2.0");

    // Verify it exists in real in-memory query
    const allNews = await getNewsListAction();
    expect(allNews.some((n: any) => n.id === post.id)).toBe(true);
  });

  it("rejects empty title with HttpError.badRequest", async () => {
    expect(createNewsAction({ title: "", content: "test" })).rejects.toThrow("Title is required");
  });
});
\`\`\`

### D. Frontend Feature Hooks & State Tests (\`features/<feature>/hooks/*.test.ts\`)
Test UI state filters, formatting helpers, and custom hooks:

\`\`\`typescript
import { describe, it, expect } from "bun:test";
import { filterNewsByKeyword } from "./useNewsFilter";

describe("Feature News: filterNewsByKeyword", () => {
  const articles = [
    { id: 1, title: "Next.js App Router Guide", category: "Tech" },
    { id: 2, title: "Zalo Mini App Architecture", category: "Mobile" },
  ];

  it("filters articles case-insensitively by title or category", () => {
    const results = filterNewsByKeyword(articles, "zalo");
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(2);
  });
});
\`\`\`

### E. API Route Handlers Tests (\`app/api/.../route.test.ts\`)
Test Next.js Route Handlers (\`GET\`, \`POST\`, \`PUT\`, \`DELETE\`):

\`\`\`typescript
import { describe, it, expect } from "bun:test";
import { GET } from "./route";

describe("API Route: GET /api/health", () => {
  it("returns HTTP 200 with server status", async () => {
    const req = new Request("http://localhost:3000/api/health");
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.status).toBe("healthy");
  });
});
\`\`\`

### F. Running Project Tests with \`com test\`
\`\`\`bash
# 1. Run all project tests
com test

# 2. Run tests for a specific domain or file
com test news
com test modules/payroll/use-cases/calculate-salary.use-case.test.ts

# 3. Live TDD Watch Mode (auto re-runs when saving files)
com test --watch

# 4. Filter test cases by description name (regex / substring)
com test --filter "calculateNetSalary"

# 5. Generate Code Coverage Report
com test --coverage

# 6. Stop immediately on first test failure
com test --bail
\`\`\`

---

## 8. AI Coding Commandments for this Codebase

1. **Backend Logic**: ALWAYS put database queries and business logic inside \`modules/<domain>/\`.
2. **Frontend Features**: ALWAYS put feature-specific UI, forms, dialogs, and hooks inside \`features/<feature>/\`.
3. **Shared UI**: Put generic, reusable primitives in \`components/ui/\` (Buttons, Inputs, Modals, Tables).
4. **App Router Pages**: Keep \`app/[route]/page.tsx\` thin; only import and compose features.
5. **Database Access**: Always use \`import { db, sql, HttpError } from "core"\`. Never create ad-hoc database connections.
6. **Testing Mandate**: Whenever you create or modify a module, use-case, action, or hook, ALWAYS write corresponding test cases and verify with \`com test\`.
7. **Hydration Safety**: Guard browser-only APIs (\`window\`, \`document\`, \`localStorage\`) inside \`useEffect\` or \`typeof window !== "undefined"\` checks.
8. **Tailwind CSS**: Use Tailwind utility classes and CSS variables defined in \`app/globals.css\` (\`bg-background\`, \`text-foreground\`, \`bg-card\`, etc.).
`;
}

// ─── Where the guide lives ───────────────────────────────────────────────────

const WEB_GUIDE_TITLE = "# Clean Architecture & AI Coding Guidelines";
const FLUTTER_GUIDE_TITLE = "# Flutter App: Architecture & AI Coding Guidelines";

/** Copies of the guide older versions of `com` wrote next to AGENTS.md */
const LEGACY_GUIDE_FILES = [
  ".antigravityrules",
  ".agents/rules/architecture.md",
  ".agent/rules/architecture.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
];
const LEGACY_GUIDE_DIRS = [".agents/rules", ".agents", ".agent/rules", ".agent", ".github"];

const isGeneratedGuide = (content: string) => content.startsWith(WEB_GUIDE_TITLE) || content.startsWith(FLUTTER_GUIDE_TITLE);

/** A Flutter app (mobile view): `pubspec.yaml` and `lib/main.dart` */
export function isFlutterProject(projectDir: string): boolean {
  return existsSync(join(projectDir, "pubspec.yaml")) && existsSync(join(projectDir, "lib", "main.dart"));
}

/**
 * The project's guide for AI coding assistants: AGENTS.md when it is a current one, a fresh one otherwise.
 * `flutter` tells the caller not to add the database schema section (Flutter apps have no `core`).
 */
export function currentAgentsGuide(projectDir: string, projectName: string, viewId: number | string): { content: string; flutter: boolean } {
  const read = (rel: string) => (existsSync(join(projectDir, rel)) ? readFileSync(join(projectDir, rel), "utf-8") : "");
  const existing = read("AGENTS.md") || LEGACY_GUIDE_FILES.map(read).find(Boolean) || "";
  if (isFlutterProject(projectDir)) {
    return { content: existing.startsWith(FLUTTER_GUIDE_TITLE) ? existing : generateFlutterAgentsGuide(projectName, viewId), flutter: true };
  }
  const current = existing.includes("CRITICAL INVIOLABLE MANDATES") && existing.includes("@pglite/core");
  const fixed = GUIDE_FIXES.reduce((text, [before, after]) => text.replace(before, () => after), existing);
  return { content: current ? fixed : generateAgentsGuide(projectName, viewId), flutter: false };
}

/**
 * Writes the guide to AGENTS.md, the one file every coding assistant reads (Claude Code through
 * a CLAUDE.md that points to it). Removes the copies older versions of `com` generated.
 */
export async function writeAgentsGuide(projectDir: string, content: string): Promise<string> {
  const agentsPath = join(projectDir, "AGENTS.md");
  await Bun.write(agentsPath, content);

  for (const rel of LEGACY_GUIDE_FILES) {
    const file = join(projectDir, rel);
    try {
      if (existsSync(file) && isGeneratedGuide(readFileSync(file, "utf-8"))) rmSync(file);
    } catch {}
  }
  for (const rel of LEGACY_GUIDE_DIRS) {
    try {
      rmdirSync(join(projectDir, rel)); // only when empty
    } catch {}
  }

  const claudePath = join(projectDir, "CLAUDE.md");
  try {
    if (!existsSync(claudePath) || isGeneratedGuide(readFileSync(claudePath, "utf-8"))) await Bun.write(claudePath, "@AGENTS.md\n");
  } catch {}
  return agentsPath;
}

/**
 * AGENTS.md of a mobile view: a Flutter UI in `lib/` (COM Studio compiles it inside its preview) and
 * a TypeScript backend in `modules/`, the same backend a web app has, called over HTTP.
 */
export function generateFlutterAgentsGuide(viewName: string, viewId: number | string): string {
  return `${FLUTTER_GUIDE_TITLE}

> **Project:** ${viewName} (View #${viewId})
> **Stack:** Flutter UI (Dart, \`lib/\`) + Com.AI.VN backend (TypeScript, \`modules/\`)

---

## 0. Rules for AI agents (read first)

1. **Two parts, two languages.** The UI is Flutter in \`lib/\`. The backend is TypeScript in \`modules/\` and runs on the server. Dart code never touches the database; TypeScript code never renders UI. Do not add React pages (\`app/page.tsx\`, \`features/\`, \`components/\`).
2. **Backend: always \`core\`.** \`import { db, sql, HttpError } from "core"\`. Never install or instantiate \`pg\`, \`postgres\`, \`prisma\`, \`drizzle\` or any other database client.
3. **The app reaches the backend through one door:** \`app/api/rpc/route.ts\`. A backend function exists for the app only when its module is listed there. From Dart, call it with \`callBackend('<module>', '<function>', [args])\` (\`lib/backend/backend.dart\`).
4. **Never hard-code the backend address.** It lives in \`lib/backend/backend_url.dart\`; COM Studio replaces it with the local \`com dev\` server while previewing.
5. **What the Flutter preview cannot run:**
   - Flutter plugins with native code (camera, geolocator, shared_preferences, firebase_*, …). Pure-Dart packages from pub.dev are fine; add them to \`pubspec.yaml\`.
   - Bundled assets (\`assets:\` / \`fonts:\` in \`pubspec.yaml\`). Use \`Image.network\`, \`Icons.*\` and the default fonts.
   - \`dart:io\`, \`dart:ffi\`, isolates and code generation (\`build_runner\`, \`*.g.dart\`, freezed, json_serializable). Write \`fromJson\` / \`toJson\` by hand.
6. **No \`flutter run\`, no Flutter SDK on this machine.** COM Studio compiles \`pubspec.yaml\` and \`lib/**/*.dart\` inside its preview and hot reloads on save. Keep \`lib/main.dart\` as the entry with \`void main()\`.
7. **Types:** \`types/db.d.ts\` and \`schema.sql\` have the exact tables and columns. Never edit them by hand.

---

## 1. Folder structure

\`\`\`
modules/<domain>/                    BACKEND (TypeScript, server): business logic and database
  index.ts                           the module's public functions (what the app may call)
  domain/<entity>.entity.ts          types and DTOs
  use-cases/<verb>-<noun>.use-case.ts        one exported async function each
  use-cases/<name>.use-case.test.ts  tests next to the code (\`com test\`)
app/api/rpc/route.ts                 the door: modules the app may call
schema.sql, types/db.d.ts            generated from the database
migrations/                          schema changes

pubspec.yaml                         FLUTTER UI (Dart)
lib/
  main.dart                          entry: runApp(const App())
  app.dart                           MaterialApp: theme, home, routes
  backend/backend.dart               callBackend(module, fn, args)
  backend/backend_url.dart           backend address (set by COM Studio in preview)
  features/<feature>/
    <feature>.dart                   barrel
    data/<feature>_api.dart          Dart models + one function per backend call
    ui/<feature>_page.dart           the page
    ui/widgets/*.dart                widgets only this feature uses
  shared/                            widgets, theme and helpers used by several features
\`\`\`

## 2. Backend (\`modules/\`)

\`\`\`ts
// modules/todos/domain/todo.entity.ts
export interface CreateTodoDTO {
  title: string;
}
\`\`\`

\`\`\`ts
// modules/todos/use-cases/get-todos.use-case.ts
import { db } from "core";

export async function getTodos() {
  return await db.selectFrom("todos").selectAll().orderBy("created_at", "desc").execute();
}
\`\`\`

\`\`\`ts
// modules/todos/use-cases/create-todo.use-case.ts
import { db, HttpError } from "core";
import type { CreateTodoDTO } from "../domain/todo.entity";

export async function createTodo(dto: CreateTodoDTO) {
  if (!dto.title?.trim()) throw HttpError.badRequest("Title is required");
  return await db.insertInto("todos").values({ title: dto.title.trim() }).returningAll().executeTakeFirstOrThrow();
}
\`\`\`

\`\`\`ts
// modules/todos/index.ts
export * from "./domain/todo.entity";
export * from "./use-cases/get-todos.use-case";
export * from "./use-cases/create-todo.use-case";
\`\`\`

\`\`\`ts
// app/api/rpc/route.ts: add the module to the list, nothing else changes
import * as todos from "@/modules/todos";

const modules: Record<string, Record<string, unknown>> = { hello, todos };
\`\`\`

- **Everything exported from a listed module's \`index.ts\` can be called by anyone who can reach the server.** Export only what the app needs, validate every argument, and throw \`HttpError.badRequest(...)\` / \`HttpError.notFound(...)\` for bad input: the message reaches the app.
- Arguments and results are JSON: plain objects, arrays, strings, numbers, booleans, null. Dates travel as ISO strings.
- ${SERVER_PACKAGE_RULE}
- ${SECRETS_RULE}
- Tests: \`com test\` runs \`*.test.ts\` on an in-memory PostgreSQL loaded from \`schema.sql\`. Import the use case and call it; do not mock the database.

## 3. Flutter UI (\`lib/\`)

\`\`\`dart
// lib/features/todos/data/todos_api.dart
import 'package:app/backend/backend.dart';

class Todo {
  const Todo({required this.id, required this.title});

  factory Todo.fromJson(Map<String, dynamic> json) => Todo(id: json['id'] as int, title: json['title'] as String);

  final int id;
  final String title;
}

/// modules/todos → getTodos()
Future<List<Todo>> getTodos() async {
  final data = await callBackend('todos', 'getTodos') as List<dynamic>;
  return [for (final row in data) Todo.fromJson(row as Map<String, dynamic>)];
}

/// modules/todos → createTodo(dto)
Future<Todo> createTodo(String title) async {
  final data = await callBackend('todos', 'createTodo', [
    {'title': title},
  ]);
  return Todo.fromJson(data as Map<String, dynamic>);
}
\`\`\`

- \`package:app/...\` is the app's own package (\`name:\` in \`pubspec.yaml\`). Use \`package:\` imports across features, relative imports inside one feature.
- Only \`data/*_api.dart\` files call \`callBackend\`. Pages call the functions of their feature's \`data/\` file, never \`callBackend\` or \`http\` directly, and contain no business rules: rules belong in \`modules/\`.
- \`callBackend\` throws \`BackendException\` (message from the backend, HTTP status). Show loading, error and empty states on every page that loads data.
- State: \`setState\`, \`FutureBuilder\`, or \`ChangeNotifier\` + \`ListenableBuilder\`. Do not add provider, riverpod, bloc or get unless the user asks for it.
- Layouts must work on a phone-sized screen (about 390 × 844) without overflow: scroll views for long content, \`SafeArea\` on pages. Material 3; read colours and text styles from \`Theme.of(context)\`.
- \`const\` constructors wherever possible; file names in \`snake_case.dart\`, one main class per file.

## 4. Adding a feature: checklist

1. Data involved? Add the table with a migration, then write the use cases in \`modules/<domain>/\` and export them from \`index.ts\`.
2. New module? Add it to \`app/api/rpc/route.ts\`.
3. Check the backend by itself first: \`POST /api/rpc\` with \`{"module": "<module>", "fn": "<function>", "args": [...]}\` returns \`{"data": ...}\` or \`{"error": "..."}\`.
4. Write \`lib/features/<feature>/data/<feature>_api.dart\` (models + calls), then the page, then wire the page in \`lib/app.dart\`.
5. Save: the preview recompiles. A Dart compile error is shown in the preview with file and line; fix it before saying the work is done.

## 5. Not there yet

- **Sign-in.** There is no user session between the app and the backend yet: every call is anonymous. Do not build features that depend on knowing who the user is without telling the user about this gap.
`;
}
