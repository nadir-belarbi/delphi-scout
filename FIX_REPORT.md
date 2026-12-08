# Adversarial Audit Remediation Report (`FIX_REPORT.md`)

**Repository:** `delphi-scout` (TriLingual Evidence Scout — Gensyn Delphi Agent Arena: Evidence Mining)  
**Base Checkpoint:** `e7b697f`  
**Remediation Commits:** `f545217` .. `52414a1` (15 atomic commits, no squash, no force-push)  
**Final Verification:** **120 / 120 tests PASS** (`30` suites, `0` fail, `0` skipped), `tsc -p tsconfig.typecheck.json --noEmit` exit `0`, `npm run build` exit `0`, `npm run verify` x2 exit `0`, `TZ=Asia/Tokyo npm test` exit `0`, `npm run dry-run -- --demo` exit `0`, `logs/` untouched during test runs (`logs_unchanged=True`), secret scan `0` matches.

---

## 1. Per-Fix Remediation Matrix (RED -> GREEN Proven)

### HIGH Severity (`H1`–`H7`)

| ID | Commit | Files Changed | New Regression Test(s) | Pre-Fix RED Failure | Post-Fix Status |
|---|---|---|---|---|---|
| **H1** | `f545217` | `src/gatekeeper/shadowJudge.ts`, `src/autopilot/ranker.ts`, `src/mining/pipeline.ts`, `tests/pre-burst-fixes.test.ts` | `H1a: runFastBurstShadowJudge with no LLM keys returns SKIPPED_NO_LLM fail-closed and candidate is ineligible in live mode`; `H1b: single-model Groq approval sets fastTrackApproved=true, dualAiUnanimous=false, and is eligible when configured in burst` | `runFastBurstShadowJudge` with no keys returned fabricated `APPROVE`, `estimatedShiftPp: 6.5`, `dualAiUnanimous: true`; `isAutopilotEligibleCandidate` bypassed Shadow Judge via `\|\| !configured`. | **GREEN** |
| **H2** | `1166c09` | `src/mining/pipeline.ts`, `src/autopilot/catalystClock.ts` | `H2a: retry within 5 min after 503 failure is NOT self-blocked by its own write-ahead claim`; `H2b: FailedSubmitLedger does NOT dead-letter 401/403/408/409/425, and autopilot skips ledger on local preflight blocks` | Retry within 5 min after 503 was self-blocked by own `claim` entry (`DUPLICATE_CLAIM`); `FailedSubmitLedger` dead-lettered 401/403/408/409/425; `WAITING_HOURLY_RESET` slept past upcoming burst windows when reserved slots remained. | **GREEN** |
| **H3 / T1** | `2517f4c` | `src/server/apiRoutes.ts`, `src/server/index.ts` | `H3: rejects forged Host and Origin headers with 403 while allowing legitimate localhost` (plus raw `http.request` traversal probes: `/../package.json`, `/%2e%2e/package.json`, `/..%2fpackage.json`, `/%2e%2e%2fpackage.json`, `/..%5cpackage.json`) | Forged `Host: evil.attacker:4310` and `Origin: https://evil.attacker` returned `200 !== 403` (DNS rebinding exposure). | **GREEN** |
| **H4** | `aa62156` | `src/gatekeeper/marketGuard.ts`, `src/gatekeeper/informationGain.ts`, `src/autopilot/ranker.ts`, `src/autopilot/catalystClock.ts`, `src/mining/pipeline.ts`, `src/delphi/demoSimulator.ts`, `src/types.ts` | `H4: blocks YES candidate when active remote prior submission has unknown direction (empty local log), allows when local log confirms YES, blocks opposite NO` | `evaluateMarketGuard` allowed `YES` submission (`true !== false`) when remote active submission existed with empty local log (unknown stance -> hedging risk). | **GREEN** |
| **H5** | `b83cf5d` | `src/delphi/client.ts`, `src/gatekeeper/marketGuard.ts` | `H5: rejects empty/garbage marketAddress in live mode and never skips cap/stance check for claim-only or replayed keys` | Live `submitEvidence` accepted non-`0x` `marketAddress`; `hydrateLocalLogsFromDisk` remembered claim-only idempotency keys; `evaluateMarketGuard` short-circuited cap/stance checks on replayed keys. | **GREEN** |
| **H6** | `5696c1d` | `src/gatekeeper/informationGain.ts`, `src/mining/pipeline.ts`, `src/server/apiRoutes.ts` | `H6: forceOverride in live mode refuses to bypass cap, cutoff, hourly limit, stale-source, crowding, or non-competition blocks` | Live `forceOverride` bypassed `stale-source`, `crowding`, and non-competition blocks via prose denylist; `Boolean("false")` coerced truthy strings. | **GREEN** |
| **H7** | `5d0cee6` | `src/gatekeeper/marketGuard.ts` | `H7: blocks non-http(s), credentials, private/local hosts, empty/generic query bypasses while allowing every real adapter URL` | `validateEvidenceUrls` allowed `file://`, embedded credentials (`user:pass@`), private/loopback IPs (`127.0.0.1`, `169.254.169.254`, `[::1]`, decimal/hex IPs), and empty/generic query strings (`/?x=1`). | **GREEN** |

### MEDIUM Severity (`M1`–`M10` + OpenF1 Fallback Broadening)

| ID | Commit | Files Changed | New Regression Test(s) | Pre-Fix RED Failure | Post-Fix Status |
|---|---|---|---|---|---|
| **M1** | `6c529d5` | `src/delphi/client.ts`, `src/autopilot/ranker.ts`, `src/types.ts`, `tests/client.test.ts`, `tests/security-audit.test.ts` | `M1: validates odds pair sums, handles {1,99}, fails closed on missing odds or missing dates, and preserves missing pots` | `{ yes: 1, no: 99 }` mis-parsed as `{1, 0.99}`; missing odds/dates fabricated `0.5`/`now+72h`; missing pots fabricated `20`/`30`. | **GREEN** |
| **M2** | `975f037` | `src/util/money.ts`, `src/tracker/qualification.ts`, `src/gatekeeper/informationGain.ts`, `src/autopilot/ranker.ts`, `src/autopilot/catalystClock.ts` | `M2: BigInt baseUnitsToUsdc rejects garbage/negative/decimals, parses 20000000 and >2^53, and ranker NEUTRAL yields 0 settlement USD` | Floating-point `Number(base)/1e6` accepted garbage/precision loss; `NEUTRAL` yielded nonzero settlement USD (`20 !== 0`); `rawShiftPp` uncapped. | **GREEN** |
| **M3** | `c418f0b` | `src/autopilot/ranker.ts`, `src/server/apiRoutes.ts`, `src/mining/pipeline.ts` | `M3: date-only today ages from 00:00Z (not flat 30m), unparseable publishedAt is stale (Infinity), and evil.es is NOT official_registry` | Date-only `today` always returned flat `30m` age; unparseable `publishedAt` wasn't `Infinity`; manual `/api/submit` stamped `publishedAt=today`, `estimatedShiftPp: 8`, and granted `official_registry` to any `.es`/`.ae` host. | **GREEN** |
| **M4** | `efcbe02` | `src/mining/noteComposer.ts`, `src/delphi/client.ts` | `M4: prefixes formula cells (=, +, @, non-numeric -), strips bare forceReview tokens, and rejects steering in text attachments` | `escapeCsvCell("=CMD()")` emitted raw formula; bare `forceReview` survived sanitizer; `submitEvidence` did not check `text/*` attachments for probability/direction steering. | **GREEN** |
| **M5** | `f9beab7` | `src/gatekeeper/informationGain.ts` | `M5: informationGain blocks Groq, Tavily, GitHub PAT, Gemini, AQ, and ghp secret tokens` | Secret linter only matched `dlph_`/`sk-` and missed `gsk_`, `tvly-`, `github_pat_`, `ghp_`, `AIza`, `AQ.`. | **GREEN** |
| **M6** | `f9beab7` | `src/gatekeeper/informationGain.ts`, `tests/hardening-m1.test.ts` | `M6: tokenizeForDedup preserves numeric tokens and normalizeUrl preserves case-sensitive paths + sorts params` | `tokenizeForDedup` stripped numeric tokens; `normalizeUrl` lowercased case-sensitive paths and failed to sort query params / strip default ports. | **GREEN** |
| **M7** | `f9beab7` | `src/gatekeeper/informationGain.ts`, `src/gatekeeper/marketGuard.ts`, `src/autopilot/catalystClock.ts` | `M7: evaluateInformationGain does not crash when standing omits strikes object` | Accessing `standing.strikes.inWindow` threw when `strikes` was absent/nullish. | **GREEN** |
| **M8** | `f9beab7` | `src/mining/pipeline.ts` | `M8: inferAdapterIdFromSubmission parses hostname strictly and splits open-meteo-ensemble` | Substring URL checks misattributed spoofed hostnames (`evil.com/eia.gov`) and lumped `open-meteo.com` under `nws-weather`. | **GREEN** |
| **M9** | `5730063` | `src/server/apiRoutes.ts` | `M9: /api/demo/reset returns 409 in live mode, /api/autopilot/start validates integers, and /api/markets caps entry-state concurrency <= 4` | `POST /api/demo/reset` returned `200 !== 409` in live mode; `/api/markets` fanned out unbounded `getEntryState` calls; oversized bodies didn't return `413`; integer/threshold bounds were unchecked. | **GREEN** |
| **M10** | `5730063` | `src/autopilot/ranker.ts`, `src/cli.ts`, `src/mining/pipeline.ts` | `M10: computeCycleSubmissionBudget coerces NaN/Infinity to 0` | `computeCycleSubmissionBudget({ submitsLeftThisHour: NaN })` returned `NaN !== 0`; `cli.ts mine --auto-submit` and live `scoutMarket({ autoSubmit: true })` bypassed `isAutopilotEligibleCandidate`. | **GREEN** |
| **OpenF1** | `5730063` | `src/adapters/openf1AbuDhabi.ts` | `OpenF1 Fallback Broadening: triggers Jolpica-F1 fallback on HTTP 500, 429, and network timeout` | Jolpica-F1 fallback only fired on HTTP `401` (`0 !== 1` cards on `500`, `429`, timeout, or empty Norris/Russell rows). | **GREEN** |

### Discrepancies (`D1`–`D6`) & Test Hardening (`T1`–`T7`)

| ID | Commit | Files Changed | New Regression Test(s) / Verification | Pre-Fix RED Failure | Post-Fix Status |
|---|---|---|---|---|---|
| **D1** | `25cb4c3` | `public/app.js` (+ `README.md`, `AUDIT_HANDOFF.md`) | Copy updated from `"5s catalyst bursts"` to `"polls 5s after each completed burst cycle (cycle time varies)"`. | Overstated cadence as fixed 5s interval regardless of cycle runtime. | **GREEN** |
| **D2** | `25cb4c3` | `src/gatekeeper/marketGuard.ts`, `scripts/dry-run.ts` | `D2 & D3: dry-run does NOT default DoraHacks wallet, relabels SIMULATED projections, and uses autopilot eligibility in live mode` | `runDryRunCoverageCycle` defaulted `dorahacksWalletAddress` to `walletAddress` and reported `walletValid: true !== false`. | **GREEN** |
| **D3** | `25cb4c3` | `src/gatekeeper/marketGuard.ts`, `tests/dry-run-m2.test.ts` | Same test as D2 (`report.eligibleCount === 0` for unverified/unaudited live candidate; formatted report matches `/SIMULATED, not evidence/i`). | Live dry-run used a weaker eligibility predicate than `isAutopilotEligibleCandidate` and labeled projections `"Dry-run projection"`. | **GREEN** |
| **D4** | `25cb4c3` | `src/delphi/client.ts` | `D4: empty live markets.json returns neutral competition-closed note (no '25 Nov 2026')` | Returned stale `"competition opens 25 Nov 2026 at 17:00 UTC"` / `"pre-opening window"` text. | **GREEN** |
| **D5** | docs commit | `AUDIT_HANDOFF.md`, `README.md`, `FIX_REPORT.md` | Reconciled line numbers, `120/120` test count, removed `"Cannot Be Bypassed"` overstatements, updated wallet & 5s cadence language. | Prior docs contained stale line numbers, `96/96` count, and overstated claims. | **GREEN** |
| **D6 / P0-13 / P1-7** | `52414a1` | `src/gatekeeper/shadowJudge.ts`, `src/mining/pipeline.ts`, `tests/catalyst-replay.test.ts` | `D6 / P0-13 / P1-7: validateShadowJudgeJson enforces shift consistency, HTTP 404 trips breaker, and disableEnvFallback blocks process.env LLM keys` | `validateShadowJudgeJson` accepted `base=40, withEvidence=42, estimatedShiftPP=20`; HTTP 404 did not trip provider breaker; dead `gemini-3.1-flash-lite-preview` remained in defaults; `process.env` keys leaked in demo/test calls. | **GREEN** |
| **T1–T7** | `2517f4c`, `52414a1` | `.nvmrc`, `src/mining/pipeline.ts`, `src/delphi/client.ts`, `src/autopilot/catalystClock.ts`, `tests/security-audit.test.ts`, `tests/dry-run-m2.test.ts`, `tests/adversarial-fixes.test.ts` | Raw `http.request` traversal (`T1`), frozen `FROZEN_NOW` dates (`T2`), temp-dir `logDir` derivation proving `logs_unchanged=True` (`T3`), explicit `seedCandidateForTest` seam (`T4`), `.nvmrc` = `20` + `package.json` `engines >=20.0.0` (`T5`), `T6` listener non-accumulation test, `verify` x2 + `TZ=Asia/Tokyo` (`T7`). | `tests/security-audit.test.ts` relied on demo-adapter fallback (`assert.ok(cands.length > 0)`) and hardcoded dates; default stores wrote into `<repo>/logs/`. | **GREEN** |

---

## 2. Existing Tests Updated (Strict Rule 4 Disclosure)

Only **5** existing test assertions/fixtures were updated, each strictly because the prior fixture encoded unsafe behavior or stale pre-hardening schemas:

1. [`tests/pre-burst-fixes.test.ts`](tests/pre-burst-fixes.test.ts#L149) (**H1**): Previously asserted `dualAiUnanimous === true` for a single-model Groq fast-burst call. Updated to assert `fastTrackApproved === true` and `dualAiUnanimous === false` so single-model approval is never mislabeled as dual-AI unanimity.
2. [`tests/client.test.ts`](tests/client.test.ts#L268) & [`tests/security-audit.test.ts`](tests/security-audit.test.ts#L29) (**M1**): Previously asserted `normalizeCompetitionMarket` returned fabricated `odds: { yes: 0.5, no: 0.5 }` and `closeAt = now + 72h` when odds/dates were missing/invalid. Updated to assert fail-closed `null` return and provided valid `closeAt` on the odds-only test fixture.
3. [`tests/hardening-m1.test.ts`](tests/hardening-m1.test.ts#L207) (**M6**): Because `tokenizeForDedup` now preserves numeric tokens, two fixtures sharing `"Fact (2026-12-01): ..."` jumped to 80% token overlap. Updated Note 2 to distinct telemetry wording (`"Update (2026-12-02): distinct gauge reading 182 cm at Kaub."`) while keeping the exact cap-3 / dedup test semantics intact.
4. [`tests/catalyst-replay.test.ts`](tests/catalyst-replay.test.ts#L178) (**P1-7**): Shared mock LLM payload previously returned hardcoded `withEvidenceProbYes: 80` and `estimatedShiftPP: 16` against `baseProbYes: 45` (19pp discrepancy > 5pp consistency gate). Updated the mock to compute `withEvidenceProbYes` consistently from `baseProbYes ± 16`.
5. [`tests/dry-run-m2.test.ts`](tests/dry-run-m2.test.ts#L50) (**D3 / T2**): Minimal `makeCandidate` mock omitted `resolutionAudit` and used hardcoded stale `publishedAt: "2026-12-01"`. Populated `resolutionAudit.passed = true` and `FROZEN_NOW`-relative timestamps so the live-mode MarketGuard cap-3 & stance-lock test passes the aligned `isAutopilotEligibleCandidate` predicate.

Zero tests were deleted, skipped, or weakened.

---

## 3. Rule 8 Review (Adjacent Files) & Unresolved / Unverified Notes

Inspected the 6 adjacent files (`src/tracker/evidenceLog.ts`, `src/gatekeeper/{resolutionAudit,staleSource,deltaAuditor,crowdingGate,oddsVelocity}.ts`) for same-class defects:
- `resolutionAudit.ts`, `staleSource.ts`, `deltaAuditor.ts`, and `oddsVelocity.ts` all fail closed cleanly on missing/unparseable dates, missing resolution fields, or missing 60m live velocity baselines.
- **Minor non-blocking observations (out of scope for this patch, left untouched per zero-scope-creep rule):**
  1. `src/tracker/evidenceLog.ts:104`: `clearMode()` rewrites the JSONL via direct `writeFileSync` rather than write-to-`.tmp` + rename (only invoked on Demo Mode reset, now blocked with `409` in live mode).
  2. `src/gatekeeper/crowdingGate.ts:16,38`: `normalizeUrlKey` does not sort query params or strip default ports (unlike `informationGain.ts`'s `normalizeUrl`), and `tokenJaccard` drops 1–2 digit tokens (`w.length >= 3`).
- **Offline verification caveat (T7):** Every test in the 120-test suite uses either Demo Mode (`DemoDelphiSimulator`) or an injected mock `fetchFn` with zero live network calls (including `P0-13` proof of 0 outbound LLM calls even with `GROQ_API_KEY` set in `process.env`). An OS-level network adapter disconnect was not toggled because this workspace runs the live Mainnet daemon on the same host.
