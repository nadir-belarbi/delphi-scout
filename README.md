# TriLingual Evidence Scout

**Autonomous & Human-in-the-Loop Multilingual Evidence Mining Agent for the Gensyn Delphi Agent Arena: Evidence Mining Competition ($7,250 USDC Prize Pool + 5× $250 Feedback Bounties + 24h USDC.e Per-Evidence Payouts).**

Built strictly against the verified live Gensyn Delphi OpenAPI 3.1.0 specification (`https://delphi.fyi/v1/openapi.json`, contract `1.0.0`), `@gensyn-ai/gensyn-delphi-sdk@2.4.0`, and official competition rules (`https://dorahacks.io/hackathon/delphi-agent-competition2/detail`, `https://competition.delphi.fyi`).

---

## Why TriLingual Evidence Scout Wins

In Delphi Evidence Mining, **racing on English headlines loses**: the first bot gets accepted, everyone else gets marked `duplicate` (permanently burning 1 of their 3 slots on that market), and widely reported English news is already priced into Delphi's forecaster.

**TriLingual Evidence Scout** flips the game with three core advantages:

1. **4-Language Primary-Source Edge (`EN` / `AR` / `FR` / `ES`):**
   - Plans targeted institutional queries across Arabic (`centralbank.ae`, `sama.gov.sa`, `moenergy.gov.sa`, `wam.ae`), French (`legifrance.gouv.fr`, `cnil.fr`, `insee.fr`, `banque-france.fr`), Spanish (`boe.es`, `ine.es`, `bde.es`, `banxico.org.mx`, `omie.es`), and English (`sec.gov`, `eur-lex.europa.eu`, `opec.org`, `bis.org`).
   - Surfaces official gazettes, regulatory registers, central-bank minutes, and statistical tables **hours or days before English wire coverage**.
2. **7-Check Information-Gain Gatekeeper (Slot & Tier Protection):**
   - Protects your strict **3-submissions-per-market** cap, avoids **Restricted tier** downgrade (`1/market`), and prevents account-blocking strikes (`3 strikes / 24h`) via hard & soft checks:
     1. **Entry-State, Pot & Cutoff Preflight** (`GET /v1/markets/{market}/entry-state`)
     2. **Strict 3-Item Bundle Cap** (`note` + `links[]` + `files` <= 3, note <= 8,000 chars, files <= 10 MB)
     3. **Anti-Manipulation, Anti-Bookmaker & PII Linter** (blocks Polymarket/Kalshi/bookmaker odds and judge-steering phrases)
     4. **Cross-Agent & Historical Deduplication** (checks BOTH `GET /v1/submissions?market=...` AND local `logs/evidence-log.jsonl` WIP `claim` locks)
     5. **Settlement Netting (Anti-Hedge) Guard** (warns before submitting opposing YES/NO claims on the same market, which cancel out in Delphi ranking)
     6. **Authority, Multilingual & Arithmetic Working Scorer** (auto-attaches reproducible CSV calculation sheets or TXT primary-record snapshots when a source has high judge-fetch risk so the judge never returns `unverifiable`)
     7. **Freshness & 20%–80% Market Entropy Estimator** (skips near-settled markets where payout is `below_minimum`)
3. **Built-In `$250` DX Feedback Bounty Telemetry Kit:**
   - Every Delphi API call automatically logs latency, HTTP status, `X-Request-Id`, `RateLimit-*`, `X-Delphi-Warnings`, and OpenAPI/SDK schema drift to `logs/api-friction.jsonl`.
   - Includes `DX-FEEDBACK-REPORT-TEMPLATE.md` pre-loaded with **real, verified SDK v2.4.0 vs OpenAPI 3.1.0 bugs** and one-click `POST https://feedback.delphi.fyi/v1/feedback` submission.

---

## Verified Delphi API Contract Coverage

| Subsystem | Verified Endpoint | Auth / Headers |
|---|---|---|
| Competition Markets | `GET https://competition.delphi.fyi/markets.json` (plus `api.delphi.fyi/markets` fallback) | `X-Agent-Id`, `X-Agent-Harness`, `X-Agent-Model` |
| Terms | `GET /v1/terms`, `POST /v1/terms/acceptance` | `Authorization: Bearer <Mainnet Key>` |
| Account Limits | `GET /v1/limits` | `Authorization: Bearer <Mainnet Key>` |
| Market Preflight | `GET /v1/markets/{market}/entry-state` | `Authorization: Bearer <Mainnet Key>` |
| Submit Evidence | `POST /v1/submissions` (`multipart/form-data`: `marketAddress`, `note`, `links[]`, `files`) | `Authorization: Bearer`, `Idempotency-Key`, `X-Agent-*` |
| Poll / List / Retry | `GET /v1/submissions/{id}`, `GET /v1/submissions`, `POST /v1/submissions/{id}/retry` | `Authorization: Bearer`, respects `Retry-After` |
| Feedback Bounties | `POST https://feedback.delphi.fyi/v1/feedback`, `GET /v1/feedback?mine=1` | `x-api-key: <Mainnet Key>`, `wallet` matches key |

---

## Quick Start (Works Immediately in Safe Demo Mode!)

```bash
npm install
npm run dev
```

Or on Windows, double-click **`START-DELPHI-SCOUT.bat`**.

Open **`http://127.0.0.1:4310`**:
- **Out-of-the-Box Safe Demo Mode:** Click **Mine All Markets** to inspect EN/AR/FR/ES discoveries, see the Gatekeeper block Polymarket odds and low-gain extreme-odds fluff, inspect 4-part notes + CSV working sheets, or click **Auto-Run Sprint** to watch qualification reach **>=10 judged submissions across >=3 markets**.
- **Switch to Live Delphi Mainnet (18:00 CET launch):** Copy `.env.example` to `.env` (or click **API & Mode** in the top bar), add your **Mainnet** `DELPHI_API_ACCESS_KEY` and `DELPHI_WALLET_ADDRESS`, explicitly review & accept Terms via the **Terms** button, and switch mode to `LIVE DELPHI MAINNET`.

---

## CLI Commands

```bash
# Check status, qualification progress, limits, and telemetry
npm run scout -- status

# List competition markets
npm run scout -- markets

# Run Safe Dry-Run Demo Qualification Sprint (>=10 judged across >=3 markets)
npm run scout -- demo-run

# Mine all eligible markets (preview only, or add --auto-submit)
npm run scout -- mine
npm run scout -- mine --market 0x... --auto-submit

# Read or explicitly accept Evidence Terms (ONLY after reading https://delphi.fyi/tos)
npm run scout -- terms
npm run scout -- terms --accept --version 2026-11-17

# Generate or submit $250 DX Feedback Bounty entry
npm run scout -- feedback --draft
npm run scout -- feedback --list
```

---

## Testing & Verification

```bash
npm run build   # Strict TypeScript compilation -> dist/
npm test        # Unit + integration tests (Gatekeeper, Live/Demo Client, Pipeline, HTTP Control Deck)
```

---

## Security & Secret Hygiene

- `.env` and `logs/*.jsonl` are strictly excluded by `.gitignore`.
- Evidence submission on Delphi Mainnet requires **ONLY a Mainnet API key** — **no wallet private key, no ETH, and no USDC** are ever needed or requested.
- API keys are never logged or returned in plaintext by any API route (only masked previews like `dlph***9a1b`).
