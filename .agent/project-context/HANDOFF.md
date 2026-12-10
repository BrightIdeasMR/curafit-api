# CuraFit Backend Engineering Handoff

## Repository & Environments
- **Repo:** `E:\Egypt_Nutrition_Local\website\dist` (`dev` -> fast-forward `main`)
- **Cloud Dev:** `https://api-dev.curafit.app` (Worker `curafit-api-dev`, `curafit-db-dev` `db5e6b09-33eb-45b5-8d65-fb06ec157d94`, `CACHE_KV` `163f47f6bc3a4db8b2d7d08f1ef3761d`, `PUSH_QUEUE` `curafit-push-dispatch-dev`)
- **Production:** `https://api.curafit.app` (Worker `curafit-api`, `curafit-db-prod` `f26f9086-7346-43e4-8da4-e6ad41f21774`, `CACHE_KV` `18bb077c8e544d0a865f58a912a0328e`, `PUSH_QUEUE` `curafit-push-dispatch`)
- **Public CDN (`R2`):** `https://cdn.curafit.app` (`curafit-catalog-public`; legacy `*.workers.dev` and `*.r2.dev` remain active until Phase 3 mobile allowlist cutover)

## Verification Commands
- `npm.cmd run memory:audit` & `npm.cmd run harness:doctor`: zero-token audit of `.agent/project-context/*.md`, rules/skills (`session-handoff`), runtime/schema/CDN hygiene, and acyclic module graph.
- `npm.cmd run check`: typecheck (`checkJs: true`), data manifest verification, esbuild Worker build, memory-bank audit, acyclic dependency check, runtime/schema/CDN hygiene guard, contract sync verification, and full HTTP/domain test suite.
- `npm.cmd run audit:matrix` & `npm.cmd run benchmark`: clinical planning matrix coverage and latency/CPU benchmarks.

## Operator Follow-Ups
1. After Phase 3 updates the mobile client (`OfflineCatalogBundleSyncer.ALLOWED_BUNDLE_HOSTS`, `ExerciseMediaCachePolicy`, `SecurityConfig`, Ktor base URLs) to `curafit.app`, set `"workers_dev": false` in `wrangler.jsonc` and disable the public `r2.dev` dev URL on `curafit-catalog-public`.
2. Configure App Store Connect ASSN v2 URL (`https://api.curafit.app/v1/webhooks/apple`) and Google Cloud Pub/Sub OIDC push (`GOOGLE_PUBSUB_OIDC_AUDIENCE=https://api.curafit.app/v1/webhooks/google-play`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL`).
