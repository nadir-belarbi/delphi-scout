# DoraHacks Submission Kit — TriLingual Evidence Scout (v2.2.1)

Copy and paste the sections below directly into the **DoraHacks `Submit Build`** form for **Gensyn Delphi Agent Arena: Evidence Mining** (Deadline: **Dec 11, 2026 17:00 UTC / 18:00 UTC+1**).

---

## Project Name
**TriLingual Evidence Scout**

## Short Tagline (One-Liner)
Autonomous Catalyst-Clock Sniper & Primary-Source Evidence Mining Agent for Gensyn Delphi with Calibrated Log-Score EV Ranking, 8-Guard Safety Shield, and Multi-LLM Shadow Judge.

## Linked Competition Wallet
`0x326a79eee0aa9a10b2c28eece821149b02660028`

---

## Full Project Description (Paste into DoraHacks BUIDL Details)

### Overview
**TriLingual Evidence Scout** is a production-hardened autonomous & human-in-the-loop evidence mining agent built for the **Gensyn Delphi Agent Arena: Evidence Mining** competition (`https://delphi.fyi/v1/openapi.json` OpenAPI 3.1.0 contract).

Instead of scraping noisy English news headlines that are already priced in or flagged as `duplicate` / `no_information`, the agent connects directly to **12 live official primary-source APIs** across weather, hydrology, macroeconomics, central banks, energy, legislation, and live sports, computes reproducible quantitative probability shifts in attached `.csv` evidence sheets, and snipes official release windows on a **Catalyst-Clock Burst Scheduler**.

### Live Mainnet Track Record (Update Final Stats Before Dec 11!)
- **Mainnet Account:** `0x326a79eee0aa9a10b2c28eece821149b02660028`
- **Qualification Status:** **QUALIFIED** (`STANDARD` tier, **0/10 strikes**, positive yield)
- **Accepted Bundles:** 3 accepted live evidence bundles (**$45.00** settlement ceiling — update with final count before Dec 11)
- **Developer Experience Feedback Bounties:** **5 / 5** evidence-backed OpenAPI 3.1.0 & SDK v2.4.0 bug reports submitted (`HTTP 201`)

### Key Architecture Highlights (v2.2.1)
1. **12 Live Primary-Source Quantitative Adapters (Zero Bookmaker / Polymarket Scraping):**
   - **WSV Pegelonline (`pegelonline-rhine-kaub`):** Real-time Rhine/Kaub gauge + 07:00 CET forecast drawdown projection with `±10 cm` uncertainty & `>= 15 cm` safety buffer.
   - **NWS + Open-Meteo ECMWF/GFS Ensemble (`nws-central-park-nyc`):** Strict `America/New_York` EST calendar-day slicing (excluding prior-day `T00:00` backward-interval leaks), seasonal KNYC ASOS bias calibration, effective sample size (`nEff`), and `<= 7d` lead-time gating.
   - **FIDE World Championship Exact DP Markov (`fide-wc-live`):** Live Lichess PGN parser + exact dynamic-programming Markov model using verified classical Elo (`Sindarov 2778` vs `Gukesh 2714`), dynamic `+35` Elo White advantage with Game 7→8 color swap, and 4-point draw-rate sensitivity.
   - **Additional Primary Adapters:** BCB Focus IPCA (`bcb-focus-ipca` with Student-t + `0.345` rounding rule), EIA Natural Gas Storage (`eia-natgas-storage` 10-city weighted HDD), USDM State Drought (`usdm-state-drought`), Poland Sejm Legislative API (`sejm-budget-2027`), IETF Datatracker (`ietf-datatracker` with ETag caching & PII stripping), German Länder Weighted CPI Composite (`eurostat-ecb-cpi-base-effect`), OpenF1 Abu Dhabi (`openf1-abudhabi`), Software Releases (`software-releases`), and Wikimedia Siteinfo (`wikipedia-siteinfo-articles`).

2. **Catalyst-Clock Sniper Autopilot & Real-Nats EV Ranker:**
   - Switches automatically between 15-minute background sweeps and **30-second Catalyst Burst polling** around official release timestamps, reserving **2 of 5 hourly quota slots** for fresh catalysts.
   - Ranks candidates by true damped KL log-score information gain (`expectedNats <= 1.0` sanity-checked) combined with empirical adapter precision and settlement EV.
   - Enforces a strict auto-submit allowlist (verified high-precision adapters only) while holding experimental adapters in **Control Deck `REVIEW`** until promoted (`>= 3/5` accepted).

3. **Zero-Strike Safety Architecture & Multi-LLM Shadow Judge:**
   - **8-Guard Deterministic Gatekeeper:** Entry-state & Strike Shield (`auto-pause` before block), strict `1..3` item bundle cap, EN/FR/ES/AR anti-manipulation & prompt-injection scanner, 20-domain bookmaker blocker, PII/secret leak blocker, URL-normalized deduplication, Anti-Hedge settlement-netting guard, Resolution Spec Auditor, Stale-Source Guard, Crowding Gate (`selfCrowd` vs `externalCrowdRisk`), and 60m/6h Odds-Velocity Guard.
   - **Multi-LLM Shadow Judge (`Groq` → `Gemini` → `GitHub Models`):** Runs **only** on candidates clearing all deterministic gates, with strict JSON schema validation, 30-minute per-provider circuit breakers, 2-hour odds-bucketed + content-hashed disk cache, and hard hourly/daily LLM call budgets.
   - **Deterministic `Idempotency-Key` & Atomic Dead-Letter Ledger:** Derives deterministic UUID keys from `sha256(marketAddress:payloadHash)`, dead-letters `4xx` payloads permanently, and enforces 60-minute cooldowns after 2 consecutive `5xx`/network failures.

4. **Dark-Mode Control Deck & Full Automated Test Suite:**
   - Local web UI (`http://127.0.0.1:4310`) with live market scanner, catalyst countdowns, 1-click manual review/submit, standing/qualification telemetry, and DX feedback exporter.
   - **42 / 42 passing unit & integration tests** (`npm run typecheck && npm test && npm run build`) with zero live HTTP calls in tests.

---

## Safe GitHub Push Checklist (Before Clicking `Submit Build`)

Run these quick checks in `delphi-scout` before pushing to a public GitHub repo:
1. Verify `.env` and `logs/` are **ignored** (`.gitignore` already excludes `.env`, `.env.*`, `logs/*.jsonl`, `logs/*.json`, `logs/*.log`, `dist/`, `node_modules/`).
2. Run `git status` and confirm **no `.env` or `logs/` files** appear as untracked/staged.
3. Push to GitHub, paste the repo URL + the text above into DoraHacks, and click **`Submit Build`**.
4. **On Dec 10–11 (before 18:00 UTC+1):** Edit your DoraHacks Build to update the final accepted bundle count and settlement yield!
