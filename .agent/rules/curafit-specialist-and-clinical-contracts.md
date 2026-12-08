---
description: Cross-cutting CuraFit backend contracts for Specialist Team brand voice, machine-readable codes, shared clinical safety gates, unit_system/region_id hydration parity, calibrationMetadata, and the 7 Golden Rules.
globs: "**/*"
alwaysApply: true
---

# CuraFit Backend Cross-Cutting Contracts (`CuraFit API v1`)

Every existing and upcoming Cloudflare Worker endpoint (`server/*.mjs`), domain module (`*.mjs`), error/coaching catalog (`contracts/*.json`), push notification template (`server/push.mjs`), and future Q&A prompt (`EPIC-06 / BRI-15`) MUST satisfy these mandatory standards while preserving backwards compatibility with existing KMM mobile clients (`{ ok: true, data, meta }` / `{ ok: false, error: { code, message, params, fieldErrors, retryable, details? }, meta }` and `js_sunday_0` weekday indexing).

---

## 1. Human-Expert Brand Voice ("CuraFit Specialist Team" — Zero AI / Automated Exposure)
- **Zero Robotic/AI Copy in User-Facing Output:** Never expose mechanical or AI terminology in any user-facing server string (plan warnings, eligibility reasons, clinical summaries, daily briefs, meal/workout explanations, push notifications, error messages shown to end users, or Q&A prompts/responses).
  - **Forbidden English terms in user-facing copy (case-insensitive):** `AI`, `AI Coach`, `Smart Coach`, `automated`, `automatic`, `automatically`, `algorithm`, `algorithmic`, `engine`, `bot`, `LLM`.
  - **Forbidden Arabic terms in any user-facing output:** Arabic equivalents of automated (`\u0622\u0644\u064A`), smart (`\u0627\u0644\u0630\u0643\u064A`), and engine (`\u0645\u062D\u0631\u0643`). (All backend API contracts, error messages, coaching messages, and docs remain 100% pure English; Arabic UI localization runs on-device in the KMM client.)
- **Canonical Brand Framing:** Frame all guidance, reviews, screening summaries, and Q&A strictly as the **CuraFit Specialist Team** (e.g., `"Ask the CuraFit Specialist Team"`, `"CuraFit Specialist Team screening summary"`).
- **Backwards-Compatible Internal Wire Keys:** Keep machine-only wire keys intact (`reviewScope`, error `code` constants) so deployed clients do not break; ensure user-facing copy is always warm, clear, and blame-free.

## 2. Machine-Readable Clinical, Warning & Calibration Codes (Non-Breaking Additive Fields)
- Keep `warnings: string[]` and add `warningCodes: string[]` (plus optional `warningItems: [{ code, params, message }]`).
- Keep `eligibility.reasons` / `eligibilityReasons: string[]` and add `eligibilityReasonCodes: string[]`.
- Register every emitted code in `contracts/coaching-codes.json` (or `contracts/error-codes.json` for `4xx`/`5xx`) and run `node scripts/sync-error-contracts.mjs` so `docs/COACHING_CODES.md` and `docs/ERROR_CODES.md` stay in sync.

## 3. Centralized Clinical Safety Gate Parity (`18–95` Adult/Senior Range, `22` Conditions)
- Single source of truth across onboarding (`/v1/eligibility`, `/v1/plans/preview`, `generate`), profile edits (`profile_update`, `profile_clinical_update`), plan renewal (`renew_plan`, `comeback_restart`), meal swaps (`replace_meal`, `meal-alternatives`, `pantry/alternatives`), dining out (`dining-out`), My Routine (`custom-meal-builder`), and workout swaps (`replace_exercise`, `exercise-alternatives`, `ad_hoc_exercise`):
  - **Age Coverage & Senior Protective Mode (`18–95`):** Adults `18–95` are supported; seniors `70+` trigger conservative safety floors (`-400 kcal` deficit cap, `>= 1.2 g/kg` protein floor, `workoutUiModeDefault: 'simple'`, `3.5 L` hydration cap, joint-safe exercise filtering).
  - **Workout Clinical Review Gate:** `>= 4` canonical active injuries OR `parqRedFlag === true` on workout-bearing tracks -> `workoutFeasible: false` (`MULTI_INJURY_REQUIRES_REVIEW` / `PARQ_CLEARANCE_REQUIRED`), while STILL evaluating `nutritionFeasible`.
  - **Multi-Condition Dietary Gate:** `>= 3` overlapping dietary-restricting chronic conditions (from the `22` canonical conditions in `clinical-constants.mjs`), OR `kidney + diabetes_t1`, OR `pregnant_* + (kidney | diabetes_t1 | diabetes_t2 | diabetes)` -> `MULTI_CONDITION_CLINICAL_REVIEW`.
  - **Mutual Exclusion & Halal/Allergen Invariants:** `diabetes_t1` + `diabetes_t2` -> `400 CONFLICTING_CONDITIONS`; zero non-halal foods/barcodes (`0` tolerance across catalog, barcode scanner, OFF fallback, and custom meals); strict `favism`, `celiac`, `lactose_intolerance`, `dash`/`hypertension`, `gout`, `kidney` (CKD potassium + KDIGO inorganic phosphate additive screening), and `offal` parity.
  - **Last-Protein-Pillar Protection & Maternal Safety Floors:** Pregnancy `>= 1800 kcal` (no deficit; T1 `+0`, T2 `+340`, T3 `+450`), breastfeeding `>= 1600 kcal` (`+400` buffer, `slow` pace), protein `>= 1.4 g/kg` + trimester add-on.

## 4. Persist & Sync `unit_system` and `region_id` + Scientific Adaptive Hydration (`dailyWaterTarget()`)
- Accept/return camelCase & snake_case: `unitSystem`/`unit_system` (`"metric" | "imperial"`), `region`/`regionId`/`region_id` (`"egypt" | "gulf" | "levant" | "maghreb"`).
- Every hydration target (`dailyWaterTarget()` / `resolveRestAndWorkoutWaterTargets()`):
  - ABW for `BMI > 30`, base `35`/`33`/`30 ml/kg`, activity `+350`/`+500 ml` (unless CKD), duration-scaled workout `+350`/`+500`/`+700 ml` + cardio intensity `5/8/11 ml/min` (`1200 ml` cap, `250 ml` CKD cap) + `10,000+` steps (`+250 ml`), diet bonuses (`keto` `+500`, `high_protein` `+300`, `low_carb` `+250`, plant-forward `+150`), clinical/maternal bonuses (`gout` `+500` unless CKD, `diabetes` `+250`, `ibs` `+150`, `kidney_stones` `+400` unless CKD, pregnancy `+300` unless CKD, breastfeeding `+600` unless CKD), warm climate (`egypt`/`gulf`) `+200 ml`, clamped `2.0..5.0 L` (`2.5 L` CKD `clinicianGuided: true`, `3.5 L` senior `70+`), plus v6 `guidanceCodes`.

## 5. Structured `calibrationMetadata` for Staged Specialist UX
- Return `calibrationMetadata` (`calibrationReasons`, `adjustedCalories`, `adjustedMacros`, `protectedJoints`, `activeProteinPillars`) on previews, plan generations/renewals, check-ins, and adaptations.

## 6. OpenAPI Source of Truth (Postman Permanently Retired)
- Maintain `contracts/openapi.yaml`, `contracts/error-codes.json`, and `contracts/coaching-codes.json` directly and sync via `node scripts/sync-error-contracts.mjs`. Do **NOT** modify `postman/*.json` or run `postman:generate`.

## 7. The 7 Golden Rules of CuraFit Engineering
1. **Two Branches Only (`dev` -> `main`):** Develop, verify CI, and QA on `dev` (`curafit-api-dev` / `curafit-db-dev`) before fast-forward merging `dev` -> `main`. Zero ad-hoc branches.
2. **Contract Single Source of Truth:** Pure-English API errors/coaching codes + `contracts/openapi.yaml` drive backend validation and mobile KMM localization.
3. **Bilingual EN/AR Parity & Push Ethics:** Mobile UI & lock-screen push notifications (`server/push.mjs`) maintain 1:1 EN/AR clarity, Western digits (`0-9`), 12h localized clocks, and strict fasting/Ramadan daylight alert suppression.
4. **CuraFit Specialist Team Voice:** Zero AI, robotic, algorithmic, or blameful terminology anywhere a user can read it.
5. **Server-Authoritative Entitlements & Clinical Safety:** Always resolve Pro/Trial/Free tier dynamically from D1 (`resolveEntitlements()`), enforce all 22 clinical safety gates identically across every nutrition/workout entry point, and strip transient `_`-prefixed state keys on load/save.
6. **Offline-First & Optimistic Concurrency:** Mutations pass through `POST /v1/commands` with `revision` CAS + `Idempotency-Key`, returning delta receipts synced cleanly against local Room cache and R2 `Catalog v6` (`591` MoveKit video exercises, `4` regions).
7. **Deterministic Gates Before Promotion:** Run `npm.cmd run check` and live Cloud Dev smoke checks on backend, and `python .agents/harness.py check`, unit tests, `android-ui` Compose preview visual checks, and physical device verification when connected on mobile.
