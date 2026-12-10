# CuraFit Backend Engineering Handoff

## Repository & Environments
- **Repo:** `E:\Egypt_Nutrition_Local\website\dist` (`dev` -> fast-forward `main`)
- **Cloud Dev:** `https://api-dev.curafit.app` (Worker `curafit-api-dev`, `curafit-db-dev` `db5e6b09-33eb-45b5-8d65-fb06ec157d94`, `CACHE_KV` `163f47f6bc3a4db8b2d7d08f1ef3761d`, `PUSH_QUEUE` `curafit-push-dispatch-dev`)
- **Production:** `https://api.curafit.app` (Worker `curafit-api`, `curafit-db-prod` `f26f9086-7346-43e4-8da4-e6ad41f21774`, `CACHE_KV` `18bb077c8e544d0a865f58a912a0328e`, `PUSH_QUEUE` `curafit-push-dispatch`)
- **Public CDN (`R2`):** `https://cdn.curafit.app` (`curafit-catalog-public`; legacy `*.workers.dev` disabled [`404`] and `*.r2.dev` public dev-URL disabled [`401`] in commit `d689fb8` across `dev` & `main`).

## Verification Commands
- `npm.cmd run memory:audit` & `npm.cmd run harness:doctor`: zero-token audit of `.agent/project-context/*.md`, rules/skills (`session-handoff`), runtime/schema/CDN hygiene, and acyclic module graph.
- `npm.cmd run check`: typecheck (`checkJs: true`), data manifest verification, esbuild Worker build, memory-bank audit, acyclic dependency check, runtime/schema/CDN hygiene guard, contract sync verification, and full HTTP/domain test suite.
- `npm.cmd run audit:matrix` & `npm.cmd run benchmark`: clinical planning matrix coverage and latency/CPU benchmarks.

## Operator Follow-Ups
1. Configure App Store Connect ASSN v2 URL (`https://api.curafit.app/v1/webhooks/apple`) and Google Cloud Pub/Sub OIDC push (`GOOGLE_PUBSUB_OIDC_AUDIENCE=https://api.curafit.app/v1/webhooks/google-play`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL`) when store accounts are provisioned.

## Next Phase — Phase 2B (Backend Modularity & Coding Standards, Pre-Phase 4)
- See full specification in `.agent/project-context/decision-log.md` (`Phase 2B Planned Backend Modularity`):
  1. Split the 6 remaining `> 1,000`-line `.mjs` runtime files (`server/custom-meal-builder.mjs`, `server/food-catalog.mjs`, `server/subscriptions.mjs`, `server/plan-lifecycle.mjs`, `server/push.mjs`, `server/social-challenges.mjs`) into cohesive `<= 550`-line domain modules while keeping native ESM `.mjs`.
  2. Enforce a hard `650`-line ceiling (`<= 450` target) for new hand-written logic modules and a non-increasing line ratchet on legacy files inside `scripts/quality/check-modules.mjs` (exempting declarative lookup/i18n templates, SQL migrations, JSON catalogs, and generated bundles).
  3. Expand `tsconfig.quality.json` (`checkJs: true`) across split money, plan-lifecycle, persistence, and workout modules using JSDoc + `types/*.d.ts`, enforcing zero `@ts-ignore` / `@ts-nocheck` suppressions in `scripts/quality/check-runtime-hygiene.mjs`.
  4. Enforce Cloudflare Workers ESM hygiene (explicit direct imports, zero barrel re-exports, zero request-scoped module globals outside `WeakMap(db)`-keyed TTL caches) and HTTP/domain/persistence separation while staying 100% behavior-preserving across all routes, `contracts/openapi.yaml`, and test suites.
