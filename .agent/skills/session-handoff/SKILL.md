---
name: session-handoff
description: Interactive end-of-chat & backend memory-bank refresh workflow (`end chat`, `refresh memory`, `/session-handoff`). Audits `.agent/project-context/*.md`, checks duplicates/stale paths/conflicts, previews updates for confirmation, and writes cleanly in pure English.
version: 2.1.0
---

# Backend Session Handoff & Memory Refresh (`/session-handoff`)

Trigger this workflow whenever the developer says **`end chat`**, **`refresh memory`**, **`/session-handoff`**, or asks to save backend handoff notes before ending or compacting a session.

Never mutate `.agent/project-context/*` silently before previewing proposed changes and receiving explicit developer confirmation (`ok` / `yes` / edits).

## 1. Zero-Token Audit & Read-Only Gather

1. Run the deterministic memory-bank audit first (0 LLM tokens):
   `npm.cmd run memory:audit -- --json`
   Inspect `status`, `errors`, `warnings` (`STALE_PATH`, `DUPLICATE_BULLET`, `UNFILLED_PLACEHOLDER`, `ARABIC_TEXT_IN_AGENT_DOC`), and `git` (`branch`, `head_sha`, `uncommitted_count`).
2. Read the current memory files under `.agent/project-context/`:
   - `HANDOFF.md`
   - `current-status.md`
   - `decision-log.md`
   - `budgets-and-slas.md`
3. If `git.uncommitted_count > 0`, clearly indicate in the preview which changes are committed and which remain in the working tree.

## 2. Check Duplicates, Conflicts & Separation of Concerns

Before drafting edits, enforce these invariants:
- **100% Pure English (Zero Arabic):** Backend memory-bank files, rules, skills, contracts, and docs must contain **zero Arabic characters** (only user-facing lock-screen push copy in `server/push.mjs` and food/exercise catalogs in `data/` hold Arabic).
- **No duplicates:** Do not duplicate permanent hosting/clinical rules already defined in `AGENTS.md` or `.agent/rules/*.md`, and do not copy bullets verbatim across `HANDOFF.md`, `current-status.md`, and `decision-log.md`.
- **Conflict detection (surface, never hide):** Flag any mismatch between observed Wrangler/CI/code state and `.agent/project-context/*.md` or `.agent/rules/*.md` (for example stale URLs, outdated binding IDs, or resolved operator follow-ups) and propose a concrete reconciliation.
- **Strict separation of concerns:**
  - `HANDOFF.md`: canonical live URLs/bindings, verification commands, and remaining operator/mobile-cutover follow-ups (`## Repository & Environments`, `## Verification Commands`, `## Operator Follow-Ups`).
  - `current-status.md`: active phase, shipped backend guarantees, and open runtime/ops items (`## Active Phase`, etc.).
  - `decision-log.md` (**append/merge only — NEVER erase existing ADRs**): dated architectural decisions, infrastructure/contract invariants, and why alternatives were rejected.
  - `budgets-and-slas.md`: verified numeric D1 query, V8 heap, bundle size, and rate-limiter SLAs in markdown table form.

## 3. Preview & Developer Confirmation

Present a concise structured preview before writing:
1. **Proposed `HANDOFF.md`** (concise bullet diff)
2. **Proposed `current-status.md`** *(only if active phase or live guarantees changed)*
3. **Proposed `decision-log.md` / `budgets-and-slas.md` updates** *(only if permanent ADRs or SLA targets changed; otherwise state `No permanent ADR/SLA changes to add.`)*
4. **Audit & Conflict Check:** Report `No conflicts or duplicates detected.` or list every `memory:audit` finding with its fix.

Ask the developer to confirm before writing.

## 4. Direct Clean Write & Final Gate (After Confirmation)

Once approved:
- Apply minimal, clean LF edits to `.agent/project-context/*`.
- Re-run `npm.cmd run memory:audit -- --strict` and confirm `status: CLEAN` (`0` errors, `0` warnings).
- Also follow the companion Android repo (`e:\AndroidProjects\CuraFit`) `.agents/skills/session-handoff/SKILL.md` preview-first workflow separately whenever shared API/CDN contracts or deploy status changed.
