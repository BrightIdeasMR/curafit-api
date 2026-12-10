---
description: Unified Cloudflare Workers + D1 + R2 Hosting and Two-Branch Contract (dev -> main) for Codex & Antigravity
globs: "**/*"
alwaysApply: true
---

# Unified Cloudflare Hosting & Two-Branch Rule (`dev` -> `main`)

1. **Canonical Cloudflare Environments (Company Account `bright.mr.ideas@gmail.com` / `92fd9fe3297cce200bf249c9f168b311`):**
   - **Cloud Dev (`dev` branch):**
     - Worker: **`curafit-api-dev`** (`https://api-dev.curafit.app`, legacy `https://curafit-api-dev.bright-ideas.workers.dev`)
     - D1 Database: **`curafit-db-dev`** (`database_id: db5e6b09-33eb-45b5-8d65-fb06ec157d94`) + `CACHE_KV` (`curafit-cache-dev`) + `PUSH_QUEUE` (`curafit-push-dispatch-dev`)
     - Private R2: **`curafit-media-dev`** | Public Catalog R2 CDN: **`curafit-catalog-public`** (`https://cdn.curafit.app`, serving `catalog-v6.sqlite.gz`)
   - **Production (`main` branch):**
     - Worker: **`curafit-api`** (`https://api.curafit.app`, legacy `https://curafit-api.bright-ideas.workers.dev`)
     - D1 Database: **`curafit-db-prod`** (`database_id: f26f9086-7346-43e4-8da4-e6ad41f21774`) + `CACHE_KV` (`curafit-cache-prod`) + `PUSH_QUEUE` (`curafit-push-dispatch`)
     - Private R2: **`curafit-media-prod`** | Public Catalog R2 CDN: **`curafit-catalog-public`** (`https://cdn.curafit.app`, serving `catalog-v6.sqlite.gz`)
2. **Two Branches Only (`dev` -> `main`):**
   - Active repository root: `e:\Egypt_Nutrition_Local\website\dist` (`https://github.com/BrightIdeasMR/curafit-api.git`).
   - Always develop, verify, and deploy on **`dev`** (`origin/dev`) first; only fast-forward merge **`dev` -> `main`** (`origin/main`) after Cloud Dev QA and green CI.
   - NEVER create ad-hoc feature branches or deploy to OpenAI preview hosting, Supabase, or GitHub Pages.
3. **Deployment Commands:**
   - Cloud Dev: `npm.cmd run check`, optional `npm.cmd run deploy:d1:dev`, then `npm.cmd run deploy:dev` and `git push origin dev`.
   - Production: `npm.cmd run check`, D1 backup before migrations, optional `npm.cmd run deploy:d1:prod`, then `npm.cmd run deploy:prod` and `git push origin main`.
