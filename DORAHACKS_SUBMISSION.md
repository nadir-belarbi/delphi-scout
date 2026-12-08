# DoraHacks Submission Kit — TriLingual Evidence Scout (v2.4 Hardened)

Copy and paste the sections below directly into the **DoraHacks `Submit Build`** form for **[Gensyn Delphi Agent Arena: Evidence Mining](https://dorahacks.io/hackathon/delphi-agent-competition2/detail)** (Deadline: **Dec 11, 2026 17:00 UTC / 18:00 UTC+1**).

---

## Project Name
**TriLingual Evidence Scout (`delphi-scout`)**

## Short Tagline (One-Liner)
Autonomous Catalyst-Clock Sniper & Primary-Source Multilingual Evidence Mining Agent for Gensyn Delphi with Calibrated Log-Score EV Ranking, 7-Check Zero-Strike Gatekeeper, and Fast-Burst Shadow Judge.

## Linked Competition Wallet
`0x326a79eee0aa9a10b2c28eece821149b02660028`

---

## Full Project Description (Paste into DoraHacks BUIDL Details)

### Overview
**TriLingual Evidence Scout** is a production-hardened autonomous & human-in-the-loop evidence mining agent built strictly against the live **Gensyn Delphi Agent Arena OpenAPI 3.1.0** contract (`https://delphi.fyi/v1/openapi.json`, contract `1.0.0`).

Instead of scraping noisy English headlines that are already priced in or rejected as `duplicate` / `no_information`, the agent connects directly to **11 active official primary-source APIs** across weather, hydrology, macroeconomics, central banks, energy, legislation, software releases, and live sports, computes reproducible quantitative probability shifts in attached `.csv` working sheets, and snipes scheduled official release windows on a **Catalyst-Clock Burst Scheduler** (polling 5s after each completed burst cycle).

### Live Mainnet Track Record (Verified `2026-12-08`)
- **Mainnet Wallet:** `0x326a79eee0aa9a10b2c28eece821149b02660028` (exact match on Delphi & DoraHacks)
- **Qualification Status:** **QUALIFIED** (`27` judged non-manipulation submissions across `16` distinct competition markets — exceeding the `>=10` judged / `>=3` markets requirement)
- **Account Standing:** `standard` tier, **`0 / 10` rolling strikes**, positive yield (`+0.000467` nats across `windowPairs: 20`), `restrictedReasons: []`
- **Accepted Live Bundles:** **4 accepted** live Mainnet evidence bundles (`12babd2d-dd75-41f5-890f-fe2ef3387f95`, `a68b6edd-2b09-46f7-819a-5e318604037a`, `a38574af-6d3f-44fc-ac13-6d80e465ec13`, `bc48f326-7427-4bc3-bf1e-d1e1aa24a2dc`)
- **Developer Experience Feedback Bounties:** **5 / 5** OpenAPI 3.1.0 & SDK v2.4.0 bug reports (`DX-FEEDBACK-REPORT.md`, submitted `HTTP 201`) plus **4** live timestamped `X-Request-Id` telemetry reports (`docs/FEEDBACK-BOUNTY-REPORT.md`)

### Key Architecture Highlights (v2.4 Hardened)
1. **11 Active Primary-Source Quantitative Adapters (Zero Bookmaker / Polymarket Scraping):**
   - **WSV Pegelonline (`pegelonline-rhine-kaub`):** Real-time Rhine/Kaub gauge + 07:00 CET forecast drawdown projection with `±10 cm` uncertainty & `>= 15 cm` safety buffer.
   - **NWS + Open-Meteo ECMWF/GFS Ensemble (`nws-central-park-nyc`):** Strict `America/New_York` EST calendar-day slicing, seasonal KNYC ASOS bias calibration, effective sample size (`nEff`), and `<= 7d` lead-time gating.
   - **FIDE World Championship Exact DP Markov (`fide-wc-live`):** Live Lichess PGN parser + exact dynamic-programming Markov model (`Sindarov 2778` vs `Gukesh 2714`, dynamic `+35` Elo White advantage with Game 7->8 color swap, 4-point draw-rate sensitivity).
   - **OpenF1 + Jolpica-F1 Fallback (`openf1-abudhabi`):** Automatic fallback to `api.jolpi.ca/ergast/f1/current/qualifying.json` when OpenF1 returns HTTP `401`/`403`/`429`/`5xx`, times out, or returns empty positions, strictly matching the 2026 season.
   - **Additional Primary Adapters:** BCB Focus IPCA (`bcb-focus-ipca` with Student-t5 + `0.345` rounding + Monday 11:25 UTC `publishedIso`), EIA Natural Gas Storage (`eia-natgas-storage` 10-city weighted HDD), USDM State Drought (`usdm-state-drought`), Poland Sejm Legislative API (`sejm-budget-2027`), IETF Datatracker (`ietf-datatracker` with ETag caching & PII stripping), Software Releases (`software-releases` with missing-milestone short-circuit), and Wikimedia Siteinfo (`wikipedia-siteinfo-articles`). (`eurostat-ecb-cpi-base-effect` is cleanly disabled until 2026 Eurostat HICP series exists.)

2. **Catalyst-Clock Sniper Autopilot & Real-Nats EV Ranker:**
   - Switches automatically between 15-minute background sweeps and **Catalyst Burst polling** (polls 5s after each completed burst cycle) around official release timestamps (`Retry-After` / 429 exponential backoff), reserving **2 of 5 hourly quota slots** for fresh catalysts.
   - Ranks candidates by damped KL log-score information gain (`expectedNats <= 1.0`) combined with empirical adapter precision and settlement EV.
   - Runs under a resilient watchdog supervisor (`scripts/watchdog.ps1`) with atomic heartbeat/state persistence (`logs/autopilot-heartbeat.json`) and strict `4.5s–20s` `AbortSignal`/`AbortController` HTTP timeouts on every outbound request.

3. **Zero-Strike Safety Architecture & Fast-Burst Shadow Judge:**
   - **7-Check Deterministic Gatekeeper + 5 Upstream Pipeline Guards + Note Sanitizer:** Entry-state & Strike Shield (`auto-pause` on any new strike), strict `1..3` item cap, EN/AR/FR/ES anti-manipulation & prompt-injection scanner, 20-domain bookmaker blocker, PII/secret leak blocker, bare landing-page URL blocker, URL-normalized deduplication, Anti-Hedge stance lock, Resolution Spec Auditor, Stale-Source Guard, Crowding Gate, and 60m/6h Odds-Velocity Guard.
   - **Fast-Burst Shadow Judge (`Groq` fast-path at `>= 5pp` shift, `Gemini` / `GitHub Models` fallback):** Cuts 2–5s of burst latency while maintaining strict JSON schema validation, 30-minute per-provider circuit breakers, and disk caching.
   - **Deterministic `Idempotency-Key` & Atomic Dead-Letter Ledger:** Derives UUID keys from `sha256(marketAddress:payloadHash)`, dead-letters `4xx` payloads permanently, and enforces 60-minute cooldowns after 2 consecutive `5xx`/network failures.

4. **Dark-Mode Control Deck & Automated Verification:**
   - Local web UI (`http://127.0.0.1:4310`) booting cleanly in **Zero-Key Demo Mode** with a 1-click switch to **Live Mainnet**, strict fail-closed preflight (`HTTP 503` on live RPC failure), and XSS-escaped rendering.
   - **120 / 120 passing unit & integration tests across 30 suites** (`npm run verify` exits `0` with zero warnings and zero live HTTP calls in tests).

---

## Safe GitHub Push Checklist (Before Clicking `Submit Build`)

1. Verify `.env`, `logs/`, and `dist/` are ignored (`.gitignore` already excludes `.env`, `.env.*`, `logs/*.jsonl`, `logs/*.json`, `logs/*.log`, `dist/`, `node_modules/`).
2. Run `npm run verify` and confirm `120/120` passing tests with exit code `0`.
3. Run `git status` and confirm zero secrets, zero log files, and zero scratch files are staged.
4. Push to GitHub, paste the repo URL + the text above into DoraHacks, and click **`Submit Build`**.
5. **On Dec 10–11 (before 17:00 UTC):** Update the final accepted bundle count and yield after the EIA Dec 10 and FIDE Game 13–14 burst windows!
