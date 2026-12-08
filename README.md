# TriLingual Evidence Scout (`delphi-scout`)

**Autonomous Catalyst-Clock Sniper & Primary-Source Multilingual Evidence Mining Agent for the [Gensyn Delphi Agent Arena: Evidence Mining](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) Competition ($7,250 USDC Prize Pool + 5× $250 Developer Feedback Bounties + 24h Automatic USDC.e Per-Evidence Payouts).**

Built strictly against the live Gensyn Delphi OpenAPI 3.1.0 specification ([`https://delphi.fyi/v1/openapi.json`](https://delphi.fyi/v1/openapi.json), contract `1.0.0`) and `@gensyn-ai/gensyn-delphi-sdk@2.4.0`.

---

## 30-Second Quickstart (Fresh Clone — Zero API Keys Needed)

```bash
git clone <your-repo-url>
cd delphi-scout
npm install
npm run verify            # Strict TypeScript check (src/scripts/tests) + 120/120 unit & integration tests + dist/ build
npm run dry-run -- --demo # Zero-key Demo Mode sweep (SIMULATED projection proving >=3 distinct markets, 0 live spend)
npm run dev               # Launches local dark-mode Control Deck at http://127.0.0.1:4310
```

- **Zero-Key Demo Mode:** Boots cleanly with no `.env` file and runs a deterministic simulator covering all Gatekeeper checks, multilingual discovery, and qualification progress.
- **Switching to Live Mainnet Mode:** Copy `.env.example` to `.env`, add your Mainnet `DELPHI_API_ACCESS_KEY` (from [`https://api-access.delphi.fyi/`](https://api-access.delphi.fyi/)) and exact `DELPHI_WALLET_ADDRESS` (from [`https://app.delphi.fyi`](https://app.delphi.fyi)), or toggle **LIVE Delphi Mainnet** in the Control Deck UI (`Settings -> API & Mode`). See **[QUICKSTART-GUIDE.md](./QUICKSTART-GUIDE.md)** for the full 5-minute live setup.

---

## Live Mainnet Track Record (Verified `2026-12-08`)

| Metric | Live Mainnet Value | Verification Source |
|---|---|---|
| **Registered Wallet** | `0x326a79eee0aa9a10b2c28eece821149b02660028` | Exact match on [Delphi App](https://app.delphi.fyi) & [DoraHacks](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) |
| **Qualification Status** | **QUALIFIED** (`27` judged non-manipulation across `16` distinct markets; requires `>=10` across `>=3`) | `GET https://delphi.fyi/v1/submissions` + `node dist/cli.js status` |
| **Account Standing** | `standard` tier · **`0 / 10` rolling strikes** · yield `+0.000467` nats (`windowPairs: 20`) | `GET https://delphi.fyi/v1/limits` |
| **Accepted Live Bundles** | **4 accepted** (`12babd2d-dd75-41f5-890f-fe2ef3387f95`, `a68b6edd-2b09-46f7-819a-5e318604037a`, `a38574af-6d3f-44fc-ac13-6d80e465ec13`, `bc48f326-7427-4bc3-bf1e-d1e1aa24a2dc`) | `GET https://delphi.fyi/v1/submissions` |
| **DX Feedback Bounties** | **5 / 5** OpenAPI 3.1.0 vs SDK v2.4.0 payloads submitted (`HTTP 201`); **4** timestamped live `X-Request-Id` telemetry proofs | [`DX-FEEDBACK-REPORT.md`](./DX-FEEDBACK-REPORT.md) & [`docs/FEEDBACK-BOUNTY-REPORT.md`](./docs/FEEDBACK-BOUNTY-REPORT.md) |
| **Automated Test Suite** | **120 / 120 passing** across **30 test suites** (`0` skipped, `0` warnings; `logs/` untouched) | `npm run verify` & [`FIX_REPORT.md`](./FIX_REPORT.md) |

---

## Architecture & Partner Code Map

| Subsystem / Partner Integration | File Path & Exact Line Numbers | Responsibility & Fail-Closed Guarantee |
|---|---|---|
| **Gensyn Delphi OpenAPI 3.1.0 Client** | [`src/delphi/client.ts`](./src/delphi/client.ts) (`L88` `normalizeCompetitionMarket`, `L190` `DelphiScoutClient`, `L891` `submitEvidence`) | Full `/v1/*` contract coverage, 15s timeouts, `Retry-After` / 429 & 5xx retry with deterministic `Idempotency-Key`, strict odds-pair & date validation (fails closed on missing/invalid odds or dates), live `0x` marketAddress check, text attachment neutrality check, non-JSON HTTP 200 `502` guard, and cursor pagination |
| **SDK Drift & Telemetry Logger** | [`src/telemetry/sdkFindingsLogger.ts`](./src/telemetry/sdkFindingsLogger.ts) (`L74` `SdkFindingsLogger`) & [`src/telemetry/frictionLogger.ts`](./src/telemetry/frictionLogger.ts) | Captures `X-Request-Id`, latency, `RateLimit-*`, and live SDK v2.4.0 vs OpenAPI 3.1.0 drift to JSONL with automatic secret/key redaction |
| **Catalyst-Clock Sniper Autopilot** | [`src/autopilot/catalystClock.ts`](./src/autopilot/catalystClock.ts) (`L368` `CatalystClockAutopilot`) & [`catalyst-calendar.json`](./catalyst-calendar.json) | Switches between 15m background sweeps and **burst mode (polls 5s after each completed cycle; cycle time varies)** around scheduled official releases, reserves 2/5 hourly quota slots for bursts, atomic JSON state/heartbeat writes, retryable-4xx / dead-letter ledger, and Strike Shield auto-pause |
| **Calibrated EV_nats Ranker & Money** | [`src/autopilot/ranker.ts`](./src/autopilot/ranker.ts) (`L120` `scoreEvNatsCandidate`, `L299` `isAutopilotEligibleCandidate`, `L349` `computeCycleSubmissionBudget`) & [`src/util/money.ts`](./src/util/money.ts) (`L5` `baseUnitsToUsdc`) | Computes damped KL log-score information gain (`expectedNats <= 1.0`), BigInt USDC base-unit parsing, `NEUTRAL` settlement=0, empirical adapter precision weighting, freshness gating, and strict auto-submit allowlist |
| **Primary-Source Adapter Registry (11 Active)** | [`src/adapters/registry.ts`](./src/adapters/registry.ts) (`L23` `DEFAULT_PRIMARY_ADAPTERS`), [`src/adapters/openf1AbuDhabi.ts`](./src/adapters/openf1AbuDhabi.ts) (`L269`), [`src/adapters/fideWcLive.ts`](./src/adapters/fideWcLive.ts) (`L91`) | Direct quantitative API ingestion with reproducible `.csv` attachments, 100% 1:1 `AbortSignal.timeout` coverage (29/29 fetches), Jolpica-F1 fallback on 401/403/429/5xx/timeout/empty positions, and exact `publishedIso` freshness propagation |
| **7-Check Information-Gain Gatekeeper** | [`src/gatekeeper/informationGain.ts`](./src/gatekeeper/informationGain.ts) (`L266` `evaluateInformationGain`) | Entry-state & Strike Shield (`auto-pause` before block), `1..3` item cap, EN/AR/FR/ES anti-manipulation & prompt-injection linter, 20-domain bookmaker blocker, expanded PII/secret leak blocker, numeric-preserving dedup & case-preserving URL norm, and fail-closed Anti-Hedge guard |
| **MarketGuard & Bare-URL Blocker** | [`src/gatekeeper/marketGuard.ts`](./src/gatekeeper/marketGuard.ts) (`L100` `validateEvidenceUrls`, `L312` `evaluateMarketGuard`, `L587` `runDryRunCoverageCycle`) | Hard-enforces `<=3` submissions/market, fail-closed single-side stance lock, scheme/credentials/private-IP/bare-URL blocking, explicit DoraHacks wallet binding, and autopilot-aligned dry-run |
| **Strike-Proof Note Sanitizer** | [`src/mining/noteComposer.ts`](./src/mining/noteComposer.ts) (`L32` `assertNeutralEvidenceNote`, `L151` `composeEvidenceBundle`) | Strips internal debug keys and probability/direction steering, neutralizes CSV formula injection (`=`, `+`, `@`, non-numeric `-`), and validates neutrality on both `note` and `text/*` attachments |
| **Multi-LLM Fast-Burst Shadow Judge** | [`src/gatekeeper/shadowJudge.ts`](./src/gatekeeper/shadowJudge.ts) (`L227` `validateShadowJudgeJson`, `L485` `runShadowJudge`, `L740` `runDualAiConsensusShadowJudge`, `L961` `runFastBurstShadowJudge`) | Fast single-model Groq path (`>=5pp` shift, fails closed to `SKIPPED_NO_LLM` without keys) + env-overridable model lists (`GROQ_MODELS`/`GEMINI_MODELS`), `<=5pp` shift consistency check, 404/429 30-min circuit breakers, and disk cache |
| **Mining & Audit Pipeline** | [`src/mining/pipeline.ts`](./src/mining/pipeline.ts) (`L104` `EvidenceMiningPipeline`, `L766` `submitCandidate`) | Chains Resolution Spec Audit -> Stale-Source Guard -> Delta Auditor -> Crowding Gate -> 60m/6h Odds-Velocity -> Gatekeeper -> Shadow Judge, with fail-closed live preflight and strict `forceOverride` allowlist |
| **Control Deck Server & API** | [`src/server/index.ts`](./src/server/index.ts) (`L114` `startControlDeckServer`) & [`src/server/apiRoutes.ts`](./src/server/apiRoutes.ts) (`L66` `validateLocalHostAndOrigin`, `L88` `handleApiRoute`) | Local dark-mode dashboard (`127.0.0.1:4310`), DNS rebinding `Host`/`Origin` `403` guard, `413` body cap, bounded entry-state concurrency (`<=4`), strict input validation, fail-closed live preflight (`503`), traversal-safe static serving, and XSS-escaped UI (`public/app.js`) |
| **Watchdog Daemon Supervisor** | [`scripts/watchdog.ps1`](./scripts/watchdog.ps1) | Monitors `logs/autopilot-heartbeat.json` for stalled loops (`> 2x interval`), respects `logs/KILL_SWITCH` and `PAUSED_SAFETY`, and auto-restarts with exponential backoff |

---

## Primary-Source Adapter Registry (Zero API Keys Required)

Every active adapter connects directly to an official API/feed, attaches a reproducible `.csv` working sheet, and enforces strict request timeouts (RSS headlines are discovery-only and never auto-submitted):

| Adapter ID | Primary Source | Verified Endpoint | Status |
|---|---|---|---|
| `pegelonline-rhine-kaub` | WSV Pegelonline (Rhine/Kaub + Maxau) | `pegelonline.wsv.de/webservices/rest-api/v2/stations/.../WV/measurements.json` | Active |
| `nws-central-park-nyc` | NWS New York/Upton + Open-Meteo ECMWF/GFS Ensemble | `api.weather.gov/gridpoints/OKX/34,38/forecast` + `ensemble-api.open-meteo.com` | Active |
| `bcb-focus-ipca` | Banco Central do Brasil Focus IPCA OData (Student-t5) | `olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/...` | Active |
| `sejm-budget-2027` | Poland Sejm RP Legislative API (Prints 3150 & 3154) | `api.sejm.gov.pl/sejm/term10/processes/3150` | Active |
| `eia-natgas-storage` | U.S. EIA Direct NGS + 10-City Weighted HDD | `ir.eia.gov/ngs/ngs.html` + `api.open-meteo.com` | Active |
| `usdm-state-drought` | U.S. Drought Monitor (NDMC) CSV API + OK Precip | `usdmdataservices.unl.edu/api/StateStatistics/...` | Active |
| `ietf-datatracker` | IETF Datatracker Draft & IESG JSON (ETag + PII strip) | `datatracker.ietf.org/doc/<slug>/doc.json` | Active |
| `software-releases` | GitHub / Node.js / Go Release APIs (short-circuits missing Go milestones) | `api.github.com/repos/<o>/<r>/releases`, `nodejs.org/dist/index.json`, `go.dev/dl/?mode=json` | Active |
| `wikipedia-siteinfo-articles` | Wikimedia Siteinfo & Daily New Pages | `en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics` | Active |
| `openf1-abudhabi` | OpenF1 Session Result API + **Jolpica-F1 Resilience Fallback** | `api.openf1.org/v1/session_result` -> `api.jolpi.ca/ergast/f1/current/qualifying.json` (on 401/403/429/5xx/timeout/empty) | Active |
| `fide-wc-live` | Lichess Official FIDE Broadcast PGN + Exact Elo/Color Markov DP | `lichess.org/api/broadcast/top` + `/round/<id>.pgn` | Active |
| `eurostat-ecb-cpi-base-effect` | ECB / Eurostat HICP + German Länder Composite | `data-api.ecb.europa.eu/service/data/ICP/M.DE.N.000000.4.INX` | Disabled until 2026 series data exists |

---

## CLI & Autopilot Commands

```bash
# Full verification gate (typecheck + 120 tests + production build)
npm run verify

# Zero-Key Demo Mode coverage dry-run (SIMULATED projection proving >=3 markets, zero live spend)
npm run dry-run -- --demo

# Live Mainnet Catalyst-Clock dry-run (audits all active markets, sends 0 submissions)
node dist/cli.js autopilot --dry --live

# Start persistent Live Mainnet Catalyst-Clock Autopilot (15m background; polls 5s after each completed burst cycle)
node dist/cli.js autopilot --live --interval 15 --max-per-cycle 2

# Start resilient Watchdog supervisor (Windows PowerShell)
powershell -ExecutionPolicy Bypass -File scripts/watchdog.ps1

# Check live Mainnet status, standing, limits, qualification, and telemetry
node dist/cli.js status

# Read or explicitly accept Evidence Terms (ONLY after reading https://delphi.fyi/tos)
node dist/cli.js terms
node dist/cli.js terms --accept --version <version>

# Generate or inspect $250 DX Feedback Bounty drafts
node dist/cli.js feedback --draft
node dist/cli.js feedback --list
```

---

## Security & Secret Hygiene

- `.env`, `.env.*`, `logs/*.jsonl`, `logs/*.json`, `logs/*.log`, `data/`, and `dist/` are excluded via [`.gitignore`](./.gitignore).
- Evidence mining on Delphi Mainnet requires **ONLY a Mainnet API key** — **no wallet private key, no mnemonic, no ETH, and no USDC** are ever needed or stored.
- API keys are never logged or returned in plaintext by any CLI command or API route (masked as `dlph***9a1b`, and scrubbed by `sanitizeFindingText` before disk telemetry writes).
- Every mutating `/api/*` route requires `Content-Type: application/json`, validates enum/object inputs strictly, and fails closed (`HTTP 503`) in live mode across BOTH manual and candidate submission paths if preflight `entry-state`, `limits`, or `submissions` reads fail.
- Full adversarial audit handoff and per-fix RED->GREEN remediation proof: **[AUDIT_HANDOFF.md](./AUDIT_HANDOFF.md)** & **[FIX_REPORT.md](./FIX_REPORT.md)**.
