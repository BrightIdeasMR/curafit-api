# CuraFit Backend Budgets & SLAs

| Metric | Budget / Target | Enforcement / Verification |
| :--- | :--- | :--- |
| Worker Cold-Start Heap (`dist/server/index.js`) | `< 40 MB` (measured ~18.5 MB) | `tests/worker-resource-limits.test.mjs`, `tests/d1-and-ram-budgets.test.mjs` |
| Worker Bundle Raw Size (`dist/server/cloudflare.js`) | `< 6.5 MB` raw (< 1.5 MB gzip) | `tests/worker-resource-limits.test.mjs` |
| `GET /v1/state` / `/v1/dashboard` 304 Fast Path | `<= 3` D1 queries (no `loadAccount`) | `tests/d1-and-ram-budgets.test.mjs` |
| `GET /v1/sync/changes` | `<= 4` D1 queries (uses `loadAccountRevision`) | `tests/d1-and-ram-budgets.test.mjs` |
| `POST /v1/foods/barcode` / `GET /v1/foods/barcode/:ean` | Free Forever (`0` quota writes) | `tests/d1-and-ram-budgets.test.mjs` |
| `resolveEntitlements()` D1 batching | `<= 4` statements in 1 batch (`0` on KV/isolate cache hit) | `tests/d1-and-ram-budgets.test.mjs` |
| `syncAndEvaluateBadges()` D1 reads | `1` batched read RTT (`0` writes on readOnly / unchanged) | `tests/d1-and-ram-budgets.test.mjs` |
| Edge Rate Limiters (`wrangler.jsonc`) | Auth `30/m`, AI `30/m`, Sync `120/m`, API `300/m` | `server/auth.mjs`, `wrangler.jsonc` |
| Static Type Safety | `checkJs: true` with 0 TypeScript diagnostics | `npm.cmd run typecheck` |
| Dependency Graph & Hygiene | Acyclic `server/`, 0 `.r2.dev` literals in `server/**/*.mjs`, 1:1 `db/schema.ts` parity | `npm.cmd run check` |
