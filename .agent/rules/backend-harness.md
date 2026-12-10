---
description: CuraFit Backend Deterministic Delivery Pipeline, Harness Doctor & Memory Handoff Protocol
globs: "**/*"
alwaysApply: true
---

# Backend Delivery & Verification Pipeline

1. **Zero-Token Pre-Deploy Gate (Run in Order Before Pushing):**
   - `npm.cmd run harness:doctor` — strict memory-bank audit (`check-memory-bank.mjs --strict`), runtime/schema/CDN hygiene guard (`check-runtime-hygiene.mjs`), and acyclic module check (`check-modules.mjs`).
   - `npm.cmd run check` — full static & test gate (`typecheck` with `checkJs: true`, `check-data-manifest`, `check-runtime-hygiene`, `check-memory-bank`, `build`, `check-modules`, `check-reference`, and all `tests/*.test.mjs`).
   - Run `npm.cmd run audit:matrix` whenever meal/workout planning engines or clinical precedence change.
2. **Two-Environment Promotion Flow (`dev` -> `main`):**
   - Apply schema migrations if needed (`npm.cmd run deploy:d1:dev`), deploy Cloud Dev (`npm.cmd run deploy:dev`), and verify live endpoints (`https://api-dev.curafit.app` + `https://cdn.curafit.app`).
   - Commit & push `dev`, watch both GitHub Actions workflows (`Verify CuraFit API engines` and `Deploy CuraFit Worker`) to `success`, then fast-forward `dev` -> `main`, export Prod D1 backup if migrating, deploy Prod (`npm.cmd run deploy:prod`), verify `https://api.curafit.app` + `https://cdn.curafit.app`, push `main`, watch Main CI to `success`, and switch local checkout back to `dev`.
3. **Interactive Session Handoff (`/session-handoff`):**
   - Keep `.agent/project-context/*` pure English (`0` Arabic), audited via `npm.cmd run memory:audit`, separated cleanly across `HANDOFF.md`, `current-status.md`, `decision-log.md` (append-only), and `budgets-and-slas.md`, and always preview changes before overwriting user-owned memory files.
