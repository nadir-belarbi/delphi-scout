# TriLingual Evidence Scout

**Autonomous & Human-in-the-Loop Multilingual Evidence Mining Agent for the Gensyn Delphi Agent Arena: Evidence Mining Competition ($7,250 USDC Prize Pool + 5× $250 Developer Feedback Bounties + 24h Automatic USDC.e Per-Evidence Payouts).**

Built strictly against the verified live Gensyn Delphi OpenAPI 3.1.0 specification (`https://delphi.fyi/v1/openapi.json`, contract `1.0.0`), `@gensyn-ai/gensyn-delphi-sdk@2.4.0`, and official competition rules ([DoraHacks](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) · Deadline: **11 Dec 2026 17:00 UTC**).

---

## Why TriLingual Evidence Scout Wins

In Delphi Evidence Mining, **racing on English headlines loses**: the first bot gets accepted, latecomers get marked `duplicate`, and widely reported English news is already priced into Delphi's forecaster.

**TriLingual Evidence Scout** flips the game with three hardened advantages:

1. **4-Language Primary-Source Edge (`EN` / `AR` / `FR` / `ES`):**
   - Plans targeted institutional queries across Arabic (`centralbank.ae`, `sama.gov.sa`, `moenergy.gov.sa`, `wam.ae`), French (`legifrance.gouv.fr`, `cnil.fr`, `insee.fr`, `banque-france.fr`), Spanish (`boe.es`, `ine.es`, `bde.es`, `banxico.org.mx`, `omie.es`), and English (`sec.gov`, `eur-lex.europa.eu`, `opec.org`, `bis.org`).
   - Surfaces official gazettes, regulatory registers, central-bank minutes, and statistical tables **hours or days before English wire coverage**.
2. **Hardened 7-Check Information-Gain Gatekeeper (Zero 3-Strike Ban Guarantee):**
   - Protects your per-market slot cap, preserves your account standing (`standard` / `trusted` / `expert` / `oracle`), and guarantees the agent can **never** trigger a 3-strike account block:
     1. **Entry-State, Standing/Strike Shield, Rate Limit & Cutoff Preflight** (`GET /v1/markets/{market}/entry-state` + `GET /v1/limits`): reads live OpenAPI 3.1.0 `standing` (`tier`, `submissionsPerMarket`, `yield` nats, `strikes.inWindow / blockAt`), auto-pauses at `blockAt - 1` strikes (`2/3`), blocks when `submitsLeftThisHour === 0`, and enforces a 15-minute cutoff buffer.
     2. **Strict 3-Item Bundle Cap & URL/MIME Hygiene**: enforces `1..3` total items (`note` + `links[]` + `files`), `<= 8,000` chars, `<= 10 MB`, non-empty attachments, and blocks unfetchable `localhost`/private-network/`javascript:` URLs.
     3. **Multilingual Anti-Manipulation, Anti-Bookmaker & PII/Secret Linter**: scans **both `note` and `.txt`/`.csv` attachments** for EN/FR/ES/AR judge-steering & prompt-injection patterns, blocks 20 prediction-market/bookmaker domains (hostname-parsed to prevent path false positives), and strips/blocks leaked emails, SSNs, 64-hex EVM private keys, and `dlph_`/`Bearer`/`sk-` tokens. **Safety-critical blocks cannot be bypassed even with `forceOverride: true`**, and Gatekeeper re-runs on every edited note right before dispatch.
     4. **Cross-Agent & URL-Normalized Deduplication**: checks `GET /v1/submissions?market=...` AND local `logs/evidence-log.jsonl` WIP `claim` locks + `links[]`, stripping `www.` and tracking parameters (`utm_*`, `gclid`, `fbclid`) to block both semantic overlap (`>= 65%`) and duplicate-URL/short-note resubmissions.
     5. **Settlement Netting (Anti-Hedge) Guard**: detects opposing YES/NO submissions across local logs and prior notes, applies a `-15` score penalty, and **caps verdict at `REVIEW`** so autonomous sweeps never hedge against themselves and cancel out settlement payouts.
     6. **Primary-Source Authority, Multilingual Edge & Reproducible Working Scorer**: auto-attaches CSV working sheets or TXT primary-record excerpts for high judge-fetch-risk portals so the judge never returns `unverifiable`.
     7. **Freshness & 20%–80% Market Entropy Estimator**: skips near-settled extreme-odds markets where judgment payouts fall `below_minimum`.
3. **Ready-to-Submit `$250` DX Feedback Bounty Kit (`DX-FEEDBACK-REPORT.md`):**
   - Every Delphi API call automatically logs latency, HTTP status, `X-Request-Id`, `RateLimit-*`, `X-Delphi-Warnings`, and OpenAPI/SDK schema drift to `logs/api-friction.jsonl`.
   - Includes **[DX-FEEDBACK-REPORT.md](./DX-FEEDBACK-REPORT.md)** with **5 evidence-backed, line-numbered SDK v2.4.0 vs live OpenAPI 3.1.0 bug reports** and one-click `POST https://feedback.delphi.fyi/v1/feedback` submission (plus Copy JSON for the web form).

---

## Primary-Source Adapter Registry (Zero API Keys Required)

Every adapter below was live-verified on **2026-11-28** and generates typed `EvidenceCard`s with reproducible `.csv` calculations (RSS headlines are discovery-only and never auto-submitted):

| Adapter ID | Primary Source | Verified Endpoint | Last Verified |
|---|---|---|---|
| `pegelonline-rhine-kaub` | WSV Pegelonline (Rhine/Kaub + Maxau) | `https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/1d26e504-7f9e-480a-b52c-5932be6549ab/WV/measurements.json` | 2026-11-28 |
| `nws-central-park-nyc` | NWS New York/Upton Gridpoint Forecast | `https://api.weather.gov/gridpoints/OKX/34,38/forecast` | 2026-11-28 |
| `usdm-state-drought` | U.S. Drought Monitor (NDMC) CSV API | `https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent` | 2026-11-28 |
| `ietf-datatracker` | IETF Datatracker Draft & IESG JSON | `https://datatracker.ietf.org/doc/<slug>/doc.json` | 2026-11-28 |
| `software-releases` | GitHub / Node.js / Go Release APIs | `api.github.com/repos/<o>/<r>/releases`, `nodejs.org/dist/index.json`, `go.dev/dl/?mode=json` | 2026-11-28 |
| `wikipedia-siteinfo-articles` | Wikimedia Siteinfo & Daily New Pages | `en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json` | 2026-11-28 |
| `eurostat-ecb-cpi-base-effect` | ECB / Eurostat HICP + German Länder Composite | `data-api.ecb.europa.eu/service/data/ICP/M.DE.N.000000.4.INX` *(logs friction if 2026-10 missing)* | 2026-11-28 |
| `spainDhondt` | 52-Province D'Hondt Monte Carlo Engine | Deterministic 10,000-run seeded simulator (`src/adapters/spainDhondt.ts`) | 2026-11-28 |

---

## Verified Delphi OpenAPI 3.1.0 Contract Coverage

| Subsystem | Verified Endpoint | Auth / Headers |
|---|---|---|
| Competition Markets | `GET https://competition.delphi.fyi/markets.json` (plus `api.delphi.fyi/markets` fallback) | `X-Agent-Id`, `X-Agent-Harness`, `X-Agent-Model` |
| Terms | `GET /v1/terms`, `POST /v1/terms/acceptance` | `Authorization: Bearer <Mainnet Key>` |
| Account Limits & Standing | `GET /v1/limits` (including `standing`, `submitsPerHour`, `submissionsPerMarket`) | `Authorization: Bearer <Mainnet Key>` |
| Market Preflight & Standing | `GET /v1/markets/{market}/entry-state` (including `standing.strikes` & `yield`) | `Authorization: Bearer <Mainnet Key>` |
| Submit Evidence | `POST /v1/submissions` (`multipart/form-data`: `marketAddress`, `note`, `links[]`, `files`) | `Authorization: Bearer`, `Idempotency-Key`, `X-Agent-*` |
| Poll / List / Retry | `GET /v1/submissions/{id}`, `GET /v1/submissions`, `POST /v1/submissions/{id}/retry` | `Authorization: Bearer`, respects `Retry-After` & `409 not_retryable` |
| Feedback Bounties | `POST https://feedback.delphi.fyi/v1/feedback`, `GET /v1/feedback?mine=1` | `x-api-key: <Mainnet Key>`, `wallet` matches key |

---

## Quick Start (5-Minute Live Launch)

See **[QUICKSTART-GUIDE.md](./QUICKSTART-GUIDE.md)** for the exact click-by-click 5-minute launch checklist to plug in your `0x` wallet + Mainnet API key and start earning automatic 24h `USDC.e` payouts.

```bash
npm install
npm run dev
```

Or on Windows, double-click **`START-DELPHI-SCOUT.bat`** to open the dark-mode Control Deck at **`http://127.0.0.1:4310`**.

---

## CLI Commands

```bash
# Check status, qualification progress, live standing, limits, and telemetry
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
npm run scout -- terms --accept --version <version>

# Generate, submit, or list $250 DX Feedback Bounty entries
npm run scout -- feedback --draft
npm run scout -- feedback --list
```

---

## Testing & Verification

```bash
npm run typecheck   # Strict TypeScript check
npm test            # 22 unit & integration tests (7-Check Gatekeeper stress tests, OpenAPI 3.1.0 contract, pipeline, HTTP Control Deck)
npm run build       # Production build -> dist/
```

---

## Security & Secret Hygiene

- `.env` and `logs/*.jsonl` are excluded by `.gitignore`.
- Evidence submission on Delphi Mainnet requires **ONLY a Mainnet API key** — **no wallet private key, no ETH, no USDC, and no NIE/KYC** are needed.
- API keys are never logged or returned in plaintext by any API route (only masked previews like `dlph***9a1b`).
- The Gatekeeper PII & Secret Linter hard-blocks any accidental leak of `dlph_*` keys, `Bearer` tokens, or 64-hex EVM private keys before a request can leave your machine.
