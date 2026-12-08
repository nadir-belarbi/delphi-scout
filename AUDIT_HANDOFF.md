# AUDIT_HANDOFF.md — TriLingual Evidence Scout (`delphi-scout`)

> **Purpose:** Independent second-AI adversarial security & competition-readiness handoff for **TriLingual Evidence Scout (`delphi-scout`)**, built for the **Gensyn Delphi Agent Arena: Evidence Mining** competition (Deadline: **Dec 11, 2026 17:00 UTC**).
> **Audit Date:** `2026-12-08` · **Verification Gate:** `npm run verify` (`tsc --noEmit` across `src/`, `scripts/`, `tests/` + **120/120 passing tests** across 30 suites + `tsc` production build -> exit code `0`). Full per-fix RED->GREEN remediation matrix: [`FIX_REPORT.md`](./FIX_REPORT.md).

---

## 1. Architecture & Trust Boundaries

```text
[11 Official Primary-Source APIs]           [Scheduled Catalyst Calendar]
  WSV / NWS / Open-Meteo / BCB / EIA /        catalyst-calendar.json
  USDM / Sejm / IETF / GitHub / Wiki /        (15m bg / polls 5s after burst cycle)
  OpenF1 -> Jolpica-F1 / Lichess PGN                     │
                │                                        ▼
                ▼                           [CatalystClockAutopilot]
  [PrimaryAdapterRegistry]                 src/autopilot/catalystClock.ts
  (29/29 fetches w/ AbortSignal.timeout)    - Strike Shield auto-pause
  (atomic stateStore w/ Windows fallback)   - 2/5 hourly burst slot reserve
  (stats.publishedIso freshness preserved)  - Fail-closed listAllSubmissions()
                │                                        │
                ▼                                        ▼
  [EvidenceMiningPipeline] (src/mining/pipeline.ts)
    1. Resolution Spec Auditor   (src/gatekeeper/resolutionAudit.ts)
    2. Stale-Source Guard        (src/gatekeeper/staleSource.ts)
    3. Delta Auditor             (src/gatekeeper/deltaAuditor.ts)
    4. Crowding Gate             (src/gatekeeper/crowdingGate.ts)
    5. 60m/6h Odds-Velocity      (src/gatekeeper/oddsVelocity.ts)
    6. 7-Check Gatekeeper        (src/gatekeeper/informationGain.ts)
    7. Fast-Burst Shadow Judge   (src/gatekeeper/shadowJudge.ts — Groq >=5pp)
                │
                ▼
  [Calibrated EV_nats Ranker] (src/autopilot/ranker.ts)
    - Damped KL log-score expectedNats <= 1.0 + empirical adapter precision
    - Auto-submit allowlist + 2nd-shot >=5pp same-direction catalyst lock
                │
                ▼
  [Pre-Dispatch Hard Locks (Defense-in-Depth)]
    - assertNeutralEvidenceNote() (src/mining/noteComposer.ts — notes + text/* attachments)
    - validateEvidenceUrls()      (src/gatekeeper/marketGuard.ts — scheme/private-IP/bare-URL)
    - evaluateMarketGuard()       (<=3/market, fail-closed stance lock, claim dedup)
    - Fail-closed live preflight  (HTTP 503 if entry-state/limits/submissions fail)
    - Strict forceOverride allowlist (live mode: off-topic/low-relevance only)
    - Deterministic Idempotency-Key + atomic 4xx dead-letter ledger
                │
                ▼
  [DelphiScoutClient] (src/delphi/client.ts) -> https://delphi.fyi/v1/submissions
    - 15s timeouts, Retry-After/429 & 5xx backoff, sanitized errors, JSONL telemetry
```

**Trust Boundaries:**
1. **Untrusted External Feeds -> Adapters:** Every external HTTP response is treated as untrusted (strict `AbortSignal.timeout`, JSON parse `try/catch`, finite numeric bounds, exact season/year filtering such as `season === "2026"` in Jolpica-F1, PII email stripping in IETF).
2. **Untrusted LLM Output -> Shadow Judge:** Strict JSON schema validator rejects non-JSON/null-coerced/out-of-range fields, trips 30-min per-provider circuit breakers, and fails closed to `REVIEW` (never auto-submits on LLM outage or disagreement).
3. **Local Web UI (`127.0.0.1:4310`) -> Server API:** Rejects forged `Host` and cross-origin `Origin` headers with `HTTP 403` (DNS rebinding guard); mutating `/api/*` endpoints require `Content-Type: application/json`, enforce `413` body-size caps, reject non-object JSON bodies and invalid enum/numeric inputs, block `/api/demo/reset` (`409`) in live mode, cap `/api/markets` `entry-state` fan-out concurrency to `4`, fail closed (`HTTP 503`) in live mode on preflight RPC errors, reject encoded/backslash/null-byte static traversal, and escape dynamic strings via `escapeHtml()` with `https?://` scheme validation.
4. **Secrets Boundary:** `.env` and `logs/*` are git-ignored; zero private keys or mnemonics are used (Mainnet API key only); `sanitizeFindingText()` redacts `Bearer`, `dlph_`, `gsk_`, `tvly-`, `github_pat_`, `AIza`, `AQ.`, `sk-`, and 64-hex keys before writing telemetry or surfacing `DelphiApiError`.

---

## 2. Live Mainnet Artifacts & Verification Proof (`2026-12-08`)

- **Platform / Contract:** Gensyn Delphi Agent Arena — OpenAPI `3.1.0` (`https://delphi.fyi/v1/openapi.json`, contract `1.0.0`) & `@gensyn-ai/gensyn-delphi-sdk@2.4.0`
- **Registered Competition Wallet (Delphi & DoraHacks exact match):** `0x326a79eee0aa9a10b2c28eece821149b02660028`
- **Live Standing (`GET https://delphi.fyi/v1/limits`):**
  - `tier: "standard"`, `submissionsPerMarket: 3`, `submitsPerHour: 5`, `restrictedReasons: []`
  - `strikes: { inWindow: 0, windowSeconds: 86400, blockAt: 10 }`
  - `yield: { judgedPairs: 20, windowPairs: 20, minPairs: 5, value: 0.0004674692813001405, floor: 0 }`
  - `terms: { version: "2026-11-18", acceptedAt: "2026-11-28T21:04:11.068Z" }`
- **Qualification Progress (`GET https://delphi.fyi/v1/submissions`):**
  - **QUALIFIED (`100%`):** `27` judged non-manipulation submissions across `16` distinct competition markets (requirement: `>=10` judged across `>=3` markets); `29` total submissions.
- **Verified Accepted Live Submission IDs (4):**
  1. `12babd2d-dd75-41f5-890f-fe2ef3387f95` (`2026-12-04T18:05:38.723Z`, market `0x36f7937d5210adb8e04ebc01c2cb029be57d8f69` — FIDE Game 9 auto-submission, `status: "accepted"`, `zeroPayReason: "below_minimum"`)
  2. `a68b6edd-2b09-46f7-819a-5e318604037a` (`2026-11-29T00:02:16.179Z`, market `0x04442be66b75030e192651cafc4aaf7426182164`, `status: "accepted"`)
  3. `a38574af-6d3f-44fc-ac13-6d80e465ec13` (`2026-11-28T23:07:08.364Z`, market `0x1d93301a27f43e038363fba7b37cf24ba026450a`, `status: "accepted"`)
  4. `bc48f326-7427-4bc3-bf1e-d1e1aa24a2dc` (`2026-11-28T22:41:59.518Z`, market `0xbb2666746de61bb1b119398f4db48a53d64e20cd`, `status: "accepted"`)
- **DX Feedback Bounties Submitted:** 5 / 5 OpenAPI 3.1.0 vs SDK v2.4.0 payloads (`DX-FEEDBACK-REPORT.md`, `HTTP 201`) + 4 live timestamped `X-Request-Id` proofs (`docs/FEEDBACK-BOUNTY-REPORT.md`).

---

## 3. Every Change Made During This Audit & Why

| File | Bug / Risk Eliminated |
|---|---|
| `src/mining/pipeline.ts` | (1) Closed **CRITICAL fail-open** in `submitCandidate()`: now throws `DelphiApiError(503)` in live mode if `getEntryState()`, `getLimits()`, or `listSubmissions()` fails instead of proceeding with `null`/`[]`. (2) Propagated `effectivePubIso` into `oddsVelocity` and `isFreshOfficialUpdate`. (3) Attributed `api.jolpi.ca` fallback URLs to `"openf1-abudhabi"` in `inferAdapterIdFromSubmission()`. |
| `src/adapters/types.ts` | (1) Fixed `evidenceCardToDiscoveredSource()` to preserve `card.stats.publishedIso` instead of truncating to `card.asOfDate` (eliminated false `96h > 6h` aging on Monday BCB Focus & Thursday USDM releases!). (2) Added Windows `EPERM`/`EBUSY` fallback on atomic `renameSync` in `AdapterStateStore.set()`. |
| `src/autopilot/catalystClock.ts` | (1) Closed fail-open when `listAllSubmissions()` fails during live non-dry-run cycles. (2) Resolved default `logs/*` and `KILL_SWITCH` paths via `PROJECT_ROOT` instead of `process.cwd()`. (3) Guarded `start()` numeric options with `Number.isFinite(...)` so `NaN` CLI flags cannot corrupt poll timers. (4) 5s catalyst burst polling with `Retry-After` / 429 backoff. |
| `src/delphi/client.ts` | (1) `normalizeCompetitionMarket()` now fails closed (`null`) when `odds` or `spotImpliedProbabilities` is explicitly malformed (`NaN`, `< 0`, `> 100`) instead of silently fabricating `0.5`. (2) Passed `safeErrorMessage` (sanitized) into `DelphiApiError` instead of raw `message`. (3) Defaulted optional `friction` parameter in constructor. |
| `src/adapters/openf1AbuDhabi.ts` | (1) Added Jolpica-F1 HTTP `401`/`403` fallback with exact status logging. (2) Enforced strict `season === "2026"` fail-closed filter (rejects missing or 2025 season). (3) Wrapped all `res.json()` calls in `try/catch` to prevent uncaught `SyntaxError` on HTML error bodies. |
| `src/server/apiRoutes.ts` | (1) Closed **fail-open** on manual `POST /api/submit`: returns HTTP `503` in live mode if `getEntryState`, `getLimits`, or `listSubmissions` fails. (2) Rejected non-object JSON bodies in `readJsonBody()`. (3) Strictly validated `direction`, `language`, and `area` (including `"keys"` and `"site"` matching `FeedbackArea` and `public/index.html`). |
| `src/server/index.ts` | (1) Stopped trusting `req.headers.host` in `new URL(...)`. (2) Checked `statSync(safeTarget).isFile()` to return `404` instead of `500` on directory paths. (3) Added `unhandledRejection`, `SIGINT`, and `SIGTERM` clean shutdown handlers. |
| `src/config.ts` | (1) Rejected invalid `mode` strings in `update()`. (2) Refused clearing `apiKey` while in `"live"` mode. |
| `src/cli.ts` | Guarded `--interval` and `--max-per-cycle` against `NaN`, and added `SIGTERM` clean shutdown handler alongside `SIGINT`. |
| `src/telemetry/sdkFindingsLogger.ts` | Expanded secret redaction regexes to cover `gsk_`, `tvly-`, `github_pat_`, `AIza`, and `AQ.` tokens. |
| `public/app.js` | Escaped `attachments[0].filename`, `bounty.state`, and `language` with `escapeHtml()`; validated `https?://` scheme on Terms link; wrapped `#btn-reset-demo` and refresh handlers with error handling; updated burst UI copy from `10s` to `5s`. |
| `tsconfig.typecheck.json` | Included `tests/**/*` in strict `tsc --noEmit` so test-file type errors can never slip past `npm run verify`. |
| `tests/security-audit.test.ts`, `tests/pre-burst-fixes.test.ts` & `tests/adversarial-fixes.test.ts` | Added 39 regression tests (24 in `adversarial-fixes.test.ts` covering H1–H7, M1–M10, OpenF1 fallback, D2–D6, T1–T6 + 15 in Phase 1–2 & pre-burst suites); isolated all test log/state stores into temp dirs (`logs/` untouched during `npm test`). |
| `src/util/money.ts` & `src/gatekeeper/shadowJudge.ts` | Added BigInt USDC base-unit parser (`baseUnitsToUsdc`); hardened Shadow Judge with fail-closed no-LLM fast-burst (`SKIPPED_NO_LLM`), separated `fastTrackApproved` vs `dualAiUnanimous`, removed dead `gemini-3.1-flash-lite-preview`, env-overridable `GROQ_MODELS`/`GEMINI_MODELS`, HTTP 404 circuit breaker, `<=5pp` shift consistency validation, and `disableEnvFallback` for demo/tests. |
| Root cleanup & Docs | Deleted untracked/staged scratch files (`You are working on \`delphi-scout\` (.txt`, `debug-bundle.txt`); replaced real masked key preview in `README.md` with dummy placeholder (`dlph***9a1b`); aligned `README.md`, `DORAHACKS_SUBMISSION.md`, `docs/FEEDBACK-BOUNTY-REPORT.md`, and `.env.example` with exact verified line numbers and live Mainnet stats. |

---

## 4. Test & Execution Proof

### A. `npm run verify` (Exit Code `0`)
```text
> trilingual-evidence-scout@1.0.0 verify
> npm run typecheck && npm test && npm run build

> tsc -p tsconfig.typecheck.json --noEmit    # src/**, scripts/**, tests/** -> 0 errors

> tsx --test tests/*.test.ts
▶ Phase 1–2 Security Audit & Fail-Closed Regression Suite
  ✔ ConfigStore.update rejects invalid mode values instead of mutating state
  ✔ normalizeCompetitionMarket fails closed on NaN, negative, or >100 odds instead of fabricating 0.5
  ✔ CatalystClockAutopilot.start ignores NaN numeric arguments and keeps safe defaults
  ✔ Control Deck server enforces strict input validation, safe static serving, and full route sweep
  ✔ POST /api/submit in live mode fails closed (503) when preflight entry-state RPC times out
  ✔ evidenceCardToDiscoveredSource preserves stats.publishedIso so scheduled releases (BCB/USDM) are not falsely aged from survey date
  ✔ ConfigStore.update refuses clearing apiKey while in live mode
  ✔ submitCandidate fails closed (503) in live mode when preflight getEntryState throws
ℹ tests 120 | suites 30 | pass 120 | fail 0 | skipped 0 | duration_ms ~1600
# Verified twice (`npm run verify` x2), under `TZ=Asia/Tokyo`, and with `logs_unchanged=True`

> tsc -p tsconfig.json                       # clean dist/ build -> 0 errors
```

### B. Zero-Key Demo Mode Dry-Run (`npm run dry-run -- --demo`, Exit Code `0`)
```text
=== DELPHI EVIDENCE SCOUT — ZERO LIVE SPEND DRY-RUN ===
Mode: Demo Mode (Zero-Key Dry-Run) | Live Submissions Sent: 0 | Wallet Valid: NO (DoraHacks wallet unset)
Markets Scanned: 6 | Candidates Discovered: 12 | Eligible: 6 | Guard-Blocked: 0
Current Diversity:   2/3 distinct markets (2/10 judged)
Projected Diversity (SIMULATED, not evidence): 5/3 distinct markets (8/10 judged) | Target >=3 Markets: PASS (Remaining Needed: 0)
Wallet Binding Warning: DoraHacks wallet not provided (set DORAHACKS_WALLET_ADDRESS to verify wallet binding).
```

### C. Live Mainnet Autopilot Dry-Run (`node dist/cli.js autopilot --dry --live`, Exit Code `0`)
```text
[2026-12-08T00:24:54.510Z] Cycle #1 (DRY-RUN) -> DRY_RUN: Dry-run audited 8 primary-source candidate(s) across 12 markets (0 eligible for live auto-submit; ZERO submissions sent).
- eia-natgas-storage   | 48%/30% | ExpNats 0.0579 | REVIEW(89) | AutoSub=NO (held for Dec 10 15:30Z official EIA release)
- fide-wc-live         | 84%/77% | ExpNats 0.0118 | BLOCK(87)  | AutoSub=NO (cap_reached 3/3 on Game 14 market)
- bcb-focus-ipca       | 57%/36% | ExpNats 0.0668 | APPROVE(89)| AutoSub=NO (Source age 13h > 6h freshness cap -> REVIEW)
- software-releases    | Go missing-milestone short-circuited (0 cards); Node/K8s/Bun gated on >48h source age
- eurostat-ecb-cpi     | Disabled until 2026 Eurostat HICP series exists (0 polls)
```

### D. Production Control Deck Server Verification (`node dist/server/index.js`, Port `4399`, Demo Mode)
```text
GET / -> HTTP 200 (21055 bytes)
GET /api/status -> HTTP 200 (32721 bytes)
GET /api/markets -> HTTP 200 (8731 bytes)
GET /api/autopilot -> HTTP 200 (1720 bytes)
GET /api/adapters -> HTTP 200 (4793 bytes)
GET /api/candidates -> HTTP 200 (17 bytes)
GET /api/submissions -> HTTP 200 (2130 bytes)
GET /api/terms -> HTTP 200 (320 bytes)
GET /api/telemetry -> HTTP 200 (47855 bytes)
GET /api/feedback -> HTTP 200 (14 bytes)
```

---

## 5. Known Limitations & Remaining Risks (Honest Attack Surface for Rival AI Auditor)

1. **`below_minimum` Judgment Payouts on Live Mainnet:** All 4 live accepted submissions currently have `bounty.amount = "0"` and `settlementUpTo = "0"` (`zeroPayReason: "below_minimum"`). Delphi does not expose the exact minimum forecaster-delta floor in `/v1/markets/{market}/entry-state`, so capturing non-zero `USDC.e` payouts depends on being first inside scheduled release bursts (`EIA Thu Dec 10 15:30Z`, `FIDE Games 12–14`, `NWS 00Z/12Z`).
2. **Burst Polling Latency Is Cycle-Dependent:** During burst windows, `CatalystClockAutopilot` schedules the next poll `5s` *after* the previous cycle finishes (cycle time varies with network latency and number of active burst markets — it is not a hard fixed 5s wall-clock tick).
3. **Local Control Deck Auth Model:** The Control Deck binds strictly to `127.0.0.1` and enforces `Host` + `Origin` localhost checks (`HTTP 403` on DNS rebinding / cross-origin), with no bearer auth because it is a local-only operator console; operators MUST NOT expose `HOST=0.0.0.0` to untrusted networks.
4. **Remaining Non-Critical Silent `catch` Blocks & Adjacent Observations:** Telemetry/cache/file-load helpers (`logs/*.json` read resilience, non-critical `listFeedback()` returning `[]` on network error, and `scoutMarket()` preview-mode reads) still swallow non-fatal read errors to keep the dashboard responsive; all **live submission dispatch paths** (`submitCandidate()`, manual `POST /api/submit`, and live `CatalystClockAutopilot` cycles) fail closed. See [`FIX_REPORT.md`](./FIX_REPORT.md) Section 3 for minor adjacent observations (`evidenceLog.ts:104`, `crowdingGate.ts:16`).
5. **Git History Cleanup Before Public Push:** Earlier commits (`f71f2da`) included untracked scratch text files (zero real secrets inside, subsequently deleted). If a pristine public git history is desired, review before pushing to GitHub.

---

## 6. Exact File Manifest (Top 12 Critical Files for Second-AI Adversarial Review)

Upload these **12 files** to your second AI auditor for a deep line-by-line attack:

1. `src/delphi/client.ts` (`L88` `normalizeCompetitionMarket`, `L190` `DelphiScoutClient`, `L891` `submitEvidence`) — Live OpenAPI 3.1.0 client, strict odds/date normalization, retry/backoff, and pre-dispatch guards.
2. `src/autopilot/catalystClock.ts` (`L368` `CatalystClockAutopilot`) — Burst scheduler (polls 5s after each completed burst cycle), Strike Shield auto-pause, retryable-4xx ledger, and live submission loop.
3. `src/mining/pipeline.ts` (`L104` `EvidenceMiningPipeline`, `L766` `submitCandidate`) — Full candidate pipeline, fail-closed `submitCandidate()`, strict hostname attribution, and live autoSubmit eligibility lock.
4. `src/gatekeeper/informationGain.ts` (`L266` `evaluateInformationGain`) — 7-check deterministic Gatekeeper (anti-manipulation, expanded secret/PII linter, numeric-preserving dedup, fail-closed anti-hedge).
5. `src/gatekeeper/marketGuard.ts` (`L100` `validateEvidenceUrls`, `L312` `evaluateMarketGuard`, `L587` `runDryRunCoverageCycle`) — `<=3/market` cap, fail-closed stance lock, scheme/private-IP/bare-URL blocker, and autopilot-aligned dry-run.
6. `src/gatekeeper/shadowJudge.ts` (`L227` `validateShadowJudgeJson`, `L485` `runShadowJudge`, `L961` `runFastBurstShadowJudge`) — Fast-burst single-model Groq judge (`>=5pp`, fail-closed without LLM key), env-overridable models, 404/429 circuit breakers, and shift consistency check.
7. `src/autopilot/ranker.ts` (`L120` `scoreEvNatsCandidate`, `L299` `isAutopilotEligibleCandidate`, `L349` `computeCycleSubmissionBudget`) — Damped KL log-score EV ranker, BigInt pot weighting, `NEUTRAL` settlement=0, and auto-submit allowlist.
8. `src/mining/noteComposer.ts` (`L32` `assertNeutralEvidenceNote`, `L151` `composeEvidenceBundle`) — Neutral factual note composer, CSV formula-injection neutralization, and hard sanitizer.
9. `src/server/apiRoutes.ts` (`L66` `validateLocalHostAndOrigin`, `L88` `handleApiRoute`) — Control Deck HTTP API routes, DNS rebinding `403` guard, `413` body cap, bounded entry-state fan-out, and fail-closed live preflight.
10. `src/adapters/openf1AbuDhabi.ts` (`L269` `openf1AbuDhabiAdapter`) — OpenF1 + Jolpica-F1 fallback on 401/403/429/5xx/timeout/empty positions (2026 season fail-closed).
11. `src/util/money.ts` (`L5` `baseUnitsToUsdc`) & `src/adapters/types.ts` — BigInt USDC base-unit conversion, atomic `AdapterStateStore`, and `publishedIso` freshness preservation.
12. `tests/adversarial-fixes.test.ts` & `tests/security-audit.test.ts` — Complete H1–H7, M1–M10, D2–D6, T1–T6, and Phase 1–2 security regression suites.
