# 🗺️ TODO — Feature Gaps vs Next.js 16 (App Router)

> **Project:** `com.ai.vn-framework`  
> **Goal:** High-Performance, Zero-Install Rust/Bun Fullstack Framework compatible with Next.js App Router conventions.  
> **Last Updated:** 2026-11-18  
> Full plan: [ROADMAP.md](./ROADMAP.md) · Compatibility matrix: [COMPAT.md](./COMPAT.md)

---

## ✅ Already supported (for reference)

App Router conventions (page/layout/template/loading/error/global-error/not-found/forbidden/unauthorized/default), dynamic & catch-all routes, route groups, parallel & intercepting routes, `route.ts` handlers, `middleware.ts` / `proxy.ts`, `instrumentation.ts`, basePath, RSC + streaming, Server Actions + `useActionState`, `'use cache'` + `cacheLife`/`cacheTag`, `generateStaticParams`, ISR, `revalidatePath`/`revalidateTag`/`updateTag`, `unstable_cache`, `cookies`/`headers`/`draftMode`, `after`/`connection`, metadata + `generateMetadata`, robots/sitemap/manifest, OG images + `next/og`, `next/link`, `next/image` optimizer, `next/font`, `next/script`, `next/dynamic`, `next/navigation` hooks, rewrites/redirects/headers, HMR.

---

## ✅ P0 — Security (Server Actions) — done 2026-11-18

- [x] **Encrypt closure variables of inline Server Actions** (Next encrypts bound values sent to the client) — `compiler-rs/src/swc_compiler/server_actions.rs`
- [x] **Origin / CSRF check** for Server Action POSTs (compare `Origin` vs `Host`)
- [x] **`serverActions.allowedOrigins`** config
- [x] **`serverActions.bodySizeLimit`** (default 1 MB) — `compiler-rs/src/rsc/mod.rs`

## 🟠 P1 — Metadata & conventions

- [ ] **`viewport` / `generateViewport`** — remove the hardcoded viewport meta in `compiler-rs/src/rsc/mod.rs:296` and wire into the metadata engine
- [ ] **`icon` / `apple-icon` generation** (`icon.tsx`, `apple-icon.tsx` via `ImageResponse`) — currently partial
- [ ] **`generateSitemaps`** (multiple sitemaps `/sitemap/[id].xml`)
- [ ] **`generateImageMetadata`**
- [ ] **`global-not-found.tsx`**
- [ ] **`instrumentation-client.ts`**

## 🟠 P1 — Build & deploy

- [ ] **`output: "export"`** — static HTML/JS export for Cloudflare Pages / Nginx / S3
- [ ] **`output: "standalone"` via `next.config`** — `com build --standalone` exists (`src/commands/standalone.ts`); map the config option to it and finish parity
- [ ] **Source maps in the dev error overlay**
- [ ] **Docker generator** (`com docker`, multi-stage `oven/bun:alpine`)

## 🟡 P2 — Rendering

- [ ] **PPR / `cacheComponents`** (Partial Prerendering)
- [ ] **Edge runtime** — `export const runtime = "edge"` is accepted but ignored (runs in Bun worker); either emulate Edge API restrictions or document clearly

## 🟡 P2 — Modules & APIs

- [ ] **`next/form`** (`<Form>` with client-side navigation for GET forms)
- [ ] **`useLinkStatus`**
- [ ] **`useReportWebVitals`**
- [ ] **`@next/mdx`** support
- [ ] **`@next/third-parties`** (Google Analytics, GTM, YouTube embed)

## 🟡 P2 — Config & DX

- [ ] **`typedRoutes`** (typed `href` for `<Link>` / `router.push`)
- [ ] **`transpilePackages`**, `compiler.*`, `experimental.*` — currently ignored with a warning; implement the most common ones
- [ ] **Bundle analyzer** (`com build --analyze`)

## ⚪ Out of scope (decide)

- [ ] **Pages Router (`pages/`)** — currently ignored with a warning (`doctor.ts:91`). Keep out of scope or plan support?

---

## 📝 Docs cleanup

- [ ] `COMPAT.md`: `standalone` is listed as missing but `com build --standalone` exists
- [ ] `COMPAT.md`: `forbidden` / `unauthorized` listed as partial but appear implemented (`next/navigation.ts:37,42`)
- [ ] Re-run `bun run compat` to verify the "110/110 pass" claim

---

## 🧩 Non-Next.js items (carried over)

- [ ] **`core` backend library pre-bundling** — `z` (Zod), `dateFns`, `uuid`, `crypto`, `jwt`, `lodash` from `"core"`
- [ ] **Global native module store** (`~/.com/native-cache`) for `sharp`, `sqlite3`, …
- [ ] **Zalo: zero-install SSR** — Bun resolver for CDN packages
- [ ] **Zalo SDK zero-config bridge** — mock `zmp-sdk` in the browser simulator
- [ ] **ZMP automated packager** — `com build --target zalo` → upload-ready zip
