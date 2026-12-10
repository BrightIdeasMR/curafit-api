# CuraFit Backend Status (`curafit-api`)

## Active Phase
- **Phase 2 & Domain Cutover (Done — `dev` & `main` live at `d689fb8`):** Backend (`curafit-api`) production/cost hardening, clinical parity, `BRI-129`/`BRI-130` fixes, `curafit.app` / `cdn.curafit.app` cutover (`200`), and legacy `*.workers.dev` (`404`) + `*.r2.dev` (`401`) deactivation complete; Mobile Phase 3 live at `d22ea09`.
- **Next Phase — Phase 2B (Immediately Pre-Phase 4):** Backend Native ESM `.mjs` Refactor & Coding Standards (split 6 legacy `> 1,000`-line modules, add `check-modules.mjs` line ratchet, expand `checkJs: true` coverage, Worker ESM/layer hygiene — see `.agent/project-context/decision-log.md`).

## Implemented Architecture & Guarantees
- **Modular Acyclic Worker Architecture:**
  - `server/worker.mjs` thinned to a ~60-line orchestrator dispatching cleanly across `server/routes/{route-context,public-routes,catalog-food-routes,auth-account-routes,subscriptions-routes,social-engagement-routes,media-specialist-routes,sync-read-routes,command-routes}.mjs`.
  - `server/coaching.mjs` refactored into a facade over `account-state.mjs`, `clinical-eligibility.mjs`, `plan-lifecycle.mjs`, `adaptive-review.mjs`, `hydration-targets.mjs`, `clinical-precedence.mjs`, and 4 domain command handlers under `server/commands/`.
  - `tsc --project tsconfig.quality.json` enforces `"checkJs": true` across clinical leaf modules, shared helpers, and Phase 2 infrastructure modules.
- **D1 Cost & Endpoint Round-Trip Reduction:**
  - `GET /v1/dashboard` combines `bootstrap`, `progressSummary`, `waterTarget`, `brief`, and `entitlements` in one ETag-cached request.
  - `loadAccountRevision()` enables 1-query pre-hydration `304` checks, lightweight `GET /v1/sync/changes`, and fast batch/command conflict checks.
  - `loadAccount()` chunks normalized slice queries (`MAX_COMPOUND_TERMS = 4` `UNION ALL` inside one `db.batch`) and supports selective `slices`.
  - `resolveEntitlements()` batches subscriptions, quotas, and active challenges into one `db.batch` + optional 60s isolate/`CACHE_KV` cache with write invalidation.
  - `syncAndEvaluateBadges()` batches social counts (scalar subqueries), ended friend challenges, and `user_badges` in one `db.batch`.
  - `runD1TtlPruning()` (`server/d1-maintenance.mjs`) executes bounded-batch D1 retention cleanup on cron while preserving `lifetime`, `trial:*`, and tombstone rows.
- **Cryptographic Store Webhooks & Edge Rate Limiters:**
  - Apple ASSN v2 verifies ES256 JWS signatures + ASN.1/DER `x5c` certificate chains pinned to Apple Root CA - G3 + `bundleId === 'com.brightideas.curafit'`.
  - Google Play Pub/Sub verifies RS256 OIDC Bearer tokens against Google JWKS (`iss`, `aud`, `email_verified`, `email`) and rejects malformed base64 payloads.
  - Edge Rate Limiters configured for `RATE_LIMITER_AUTH` (30/min), `RATE_LIMITER_AI` (30/min), `RATE_LIMITER_SYNC` (120/min), and `RATE_LIMITER_API` (300/min).
- **Primary D1 Food Search, Reduced Bundle & CDN Abstraction:**
  - `server/food-catalog.mjs` queries D1 `catalog_foods` FTS5 + `food_portions` as primary source with automatic fallback when unseeded.
  - `scripts/build.mjs` trims bulk `index.json` / `recipe_estimates.json` and duplicated exercise descriptions/URL prefixes, keeping Worker cold heap < 20 MB (`< 40 MB` SLA).
  - `server/catalog-cdn.mjs` centralizes `PUBLIC_CDN_BASE_URL` resolution with zero hardcoded `.r2.dev` URLs in `server/**/*.mjs`.
- **Unified Free/Pro & Report 3 Clinical Parity (`QA-01..QA-25`):**
  - `barcode_scanner` and `cycle_gentle_session` are Free Forever; whole-meal swaps (`replace_meal`), voluntary exercise swaps (`replace_exercise`), Week-2+ `renew_plan`, and `1-7d` custom workout plans are Pro-only; 3-tier MENA PPP pricing (`monthly/quarterly/annual`); WhatsApp referral cap `4/yr` with behavioral activation.
  - Complete Report 3 clinical rules (SGLT2i keto lock `>=130g` CHO, lactation `>=1800 kcal` & `>=200g` CHO, CKD Stage 5D upward dialysis reversal `1.0-1.2 g/kg`, Senior `70+` BMI `<30`/`<20` & Valsalva guards, GLP-1/MASLD floors, Gout legume unban, `Erk Sous` block, Celiac/G6PD MENA traps including Jameed/Jallab/Vimto, EWMA 6 calibration gates, Ramadan `logical_day_cutoff = max(03:30, local_Fajr+15m)` & Day-0 Suhoor forward binding).
