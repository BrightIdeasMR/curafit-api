# CuraFit Backend Engineering Handoff

## Repository & Environments
- **Repo:** `E:\Egypt_Nutrition_Local\website\dist` (`dev` -> fast-forward `main`)
- **Cloud Dev:** `curafit-api-dev.bright-ideas.workers.dev` (`curafit-db-dev` `db5e6b09-33eb-45b5-8d65-fb06ec157d94`)
- **Production:** `curafit-api.bright-ideas.workers.dev` (`curafit-db-prod` `f26f9086-7346-43e4-8da4-e6ad41f21774`)

## Verification Commands
- `npm.cmd run check`: typecheck (`checkJs: true`), data manifest verification, esbuild Worker build, acyclic dependency check, runtime/schema/CDN hygiene guard, contract sync verification, and full HTTP/domain test suite.
- `npm.cmd run audit:matrix` & `npm.cmd run benchmark`: clinical planning matrix coverage and latency/CPU benchmarks.

## Operator Follow-Ups (When Provisioning Custom Domain & Stores)
1. When a custom domain (e.g. `cdn.curafit.com`) is attached to R2 bucket `curafit-catalog-public`, update `PUBLIC_CDN_BASE_URL` and `CATALOG_SQLITE_BUNDLE_URL` in `wrangler.jsonc` — zero code changes required.
2. When upgrading to Workers Paid, uncomment the `"queues"` binding in `wrangler.jsonc` (`PUSH_QUEUE` is already wired in `server/push.mjs` and `server/cloudflare-entry.mjs`).
3. Configure App Store Connect ASSN v2 URL (`https://curafit-api.bright-ideas.workers.dev/v1/webhooks/apple`) and Google Cloud Pub/Sub OIDC push (`GOOGLE_PUBSUB_OIDC_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL`).
