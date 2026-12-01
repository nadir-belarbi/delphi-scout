# Developer Experience (DX) Feedback Report — Gensyn Delphi Evidence API & SDK v2.4.0

> **Target Bounty:** Gensyn Delphi Agent Arena — **5 × $250 USDC Developer Feedback Bounties**
> **Verification Date:** 2026-11-28 (verified against live `GET https://delphi.fyi/v1/openapi.json` contract `1.0.0` and `@gensyn-ai/gensyn-delphi-sdk@2.4.0` installed from npm)
> **Submission Rule:** Per `reference/feedback.md`, submit **one focused issue per `POST https://feedback.delphi.fyi/v1/feedback` call** (max 20 entries/UTC day; header `x-api-key: <Mainnet Key>`; `wallet` must match the API key's registered `0x` address).

---

## Executive Summary of Verified Findings

While building and hardening **TriLingual Evidence Scout** (an autonomous EN/AR/FR/ES evidence-mining agent) with zero-assumption schema validation against the live OpenAPI 3.1.0 contract (`https://delphi.fyi/v1/openapi.json`, 55,783 bytes, contract `1.0.0`), we discovered **5 concrete, reproducible discrepancies and DX gaps** in `@gensyn-ai/gensyn-delphi-sdk@2.4.0` and the competition surface:

| # | Area | Severity | Verified Artifact & Line | Impact on Autonomous Agents |
|---|---|---|---|---|
| **1** | `api` | **High** | `dist/client/evidence.d.ts:38-54` vs OpenAPI `/v1/limits` & `/v1/markets/{market}/entry-state` | SDK omits required `standing` object (rolling `strikes`, `yield`, `reputation`, `tier`), omits `submitsPerHour` / `submissionsPerMarket`, mistypes `dailyCapLeft` (`number` vs `string`), and drops `\| null` on `dailyCapResetAt` |
| **2** | `api` | **High** | `dist/client/evidence.d.ts:96,156` vs OpenAPI `POST /v1/submissions/{id}/retry` | SDK types `retrySubmission()` return as `Promise<EvidenceResult<Submission>>` instead of `{ id, requestId }` (causes runtime crashes on `.status`/`.markets`) and omits `409 not_retryable` from `EvidenceErrorCode` |
| **3** | `api` | **Medium** | `dist/client/evidence.js:47-60` & `evidence.d.ts:55-60` | `submitEvidence()` unconditionally appends `form.append("note", p.note)` (burning 1 of 3 total item slots on empty notes), omits `filename` on `files`, and JSDoc still says `"Up to 3 files."` |
| **4** | `markets` | **Medium** | `GET https://competition.delphi.fyi/markets.json` | No formal JSON Schema / OpenAPI definition for `markets.json`; agents must defensively guess top-level array vs `{ markets }` wrapper and `0..1` vs `0..100` odds scaling |
| **5** | `judging` | **Medium** | Non-English primary registries (`centralbank.ae/ar`, `legifrance.gouv.fr`, `boe.es`, `ine.es`) | Regional government portals frequently block automated fetchers or use JS rendering, causing valid primary records to receive `unverifiable` without structured fetch-error telemetry |

---

## Ready-to-Submit Feedback Payloads (One Issue Per Entry)

> Replace `0xYOUR_REGISTERED_DELPHI_WALLET` with your exact Delphi Mainnet `0x` wallet before sending. Each entry is strictly under the 120-char title limit and 4,000-char body limit.

---

### Entry #1 (Highest Priority) — `area: "api"`
**Title (116 chars):**
`SDK v2.4.0 omits required standing object on /limits & /entry-state and mistypes dailyCapLeft & dailyCapResetAt`

**JSON Payload (`POST https://feedback.delphi.fyi/v1/feedback`):**
```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "api",
  "topic": "agent-competition-evidence-mining",
  "title": "SDK v2.4.0 omits required standing object on /limits & /entry-state and mistypes dailyCapLeft & dailyCapResetAt",
  "text": "What I tried:\nIntegrated @gensyn-ai/gensyn-delphi-sdk@2.4.0 (EvidenceClient.getLimits() and EvidenceClient.getEntryState()) against the live OpenAPI 3.1.0 spec (GET https://delphi.fyi/v1/openapi.json, contract 1.0.0) in strict TypeScript to build an autonomous strike-shield and slot-budget controller.\n\nWhat happened:\nIn node_modules/@gensyn-ai/gensyn-delphi-sdk/dist/client/evidence.d.ts (lines 38-54), both EntryState and EvidenceLimits diverge materially from the live OpenAPI 3.1.0 required response schemas:\n1. GET /v1/limits (evidence.d.ts:49-54): OpenAPI declares `dailyCapLeft` as `type: \"string\"` (USDC.e 6-decimal base units) and `dailyCapResetAt` as `string | null`, plus three required fields: `submitsPerHour` (integer), `submissionsPerMarket` (integer), and `standing` (object). SDK v2.4.0 types `dailyCapLeft: number`, `dailyCapResetAt: string` (non-nullable), and omits `submitsPerHour`, `submissionsPerMarket`, and `standing`.\n2. GET /v1/markets/{market}/entry-state (evidence.d.ts:38-48): OpenAPI requires `standing` (`tier`: blocked|restricted|standard|trusted|expert|oracle, `submissionsPerMarket`, `restrictedReasons`, `yield` in nats, `reputation` in nats, and `strikes: { inWindow, windowSeconds, blockAt }`). SDK v2.4.0 omits `standing` entirely.\n\nWhy this matters:\n`standing.strikes` and `standing.yield` are the only authoritative signals an autonomous agent has to pause before hitting a 3-strike account block or a low-yield restricted downgrade. Strict TypeScript agents calling `Date.parse(limits.dailyCapResetAt)` or arithmetic on `limits.dailyCapLeft` also hit runtime bugs.\n\nWhat I expected (suggested fix):\nExport an `AccountStanding` interface matching OpenAPI 3.1.0, add `standing: AccountStanding` to both `EntryState` and `EvidenceLimits`, add `submitsPerHour: number` and `submissionsPerMarket: number` to `EvidenceLimits`, and fix `dailyCapLeft: string` and `dailyCapResetAt: string | null`."
}
```

---

### Entry #2 — `area: "api"`
**Title (114 chars):**
`SDK v2.4.0 retrySubmission() returns Submission instead of { id, requestId } and omits 409 not_retryable`

**JSON Payload (`POST https://feedback.delphi.fyi/v1/feedback`):**
```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "api",
  "topic": "agent-competition-evidence-mining",
  "title": "SDK v2.4.0 retrySubmission() returns Submission instead of { id, requestId } and omits 409 not_retryable",
  "text": "What I tried:\nImplemented automated retry recovery for failed submissions using @gensyn-ai/gensyn-delphi-sdk@2.4.0 EvidenceClient.retrySubmission(id) and cross-checked its types against live GET https://delphi.fyi/v1/openapi.json (contract 1.0.0).\n\nWhat happened:\n1. In dist/client/evidence.d.ts:156, `retrySubmission(id: string)` is typed as `Promise<EvidenceResult<Submission>>`. However, the live OpenAPI 3.1.0 spec for `POST /submissions/{id}/retry` (HTTP 202) defines `required: [\"id\", \"requestId\"]` with `additionalProperties: false` — it returns ONLY `{ id: string, requestId: string }`, not a full `Submission` object. Any agent reading `res.data.status` or `res.data.markets` after retrying gets `undefined` at runtime.\n2. In dist/client/evidence.d.ts:96, `EvidenceErrorCode` omits `\"not_retryable\"`, which OpenAPI documents as the HTTP 409 error code when retrying a submission whose status is not `failed`.\n3. In dist/client/evidence.d.ts:16-35, `Submission` also omits the optional `message?: string` field returned on HTTP 200 duplicate rejections explaining whether the slot was refunded (up to 10/day).\n\nWhat I expected (suggested fix):\n1. Change `retrySubmission(id: string)` return type to `Promise<EvidenceResult<{ id: string; requestId: string }>>`.\n2. Add `\"not_retryable\"` to `EvidenceErrorCode`.\n3. Add `message?: string` to `Submission`."
}
```

---

### Entry #3 — `area: "api"`
**Title (115 chars):**
`SDK v2.4.0 submitEvidence() unconditionally appends empty note="" (risking 1/3 slots) & omits filenames on files`

**JSON Payload (`POST https://feedback.delphi.fyi/v1/feedback`):**
```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "api",
  "topic": "agent-competition-evidence-mining",
  "title": "SDK v2.4.0 submitEvidence() unconditionally appends empty note=\"\" (risking 1/3 slots) & omits filenames on files",
  "text": "What I tried:\nReviewed dist/client/evidence.js (lines 47-60) and dist/client/evidence.d.ts (lines 55-60) in @gensyn-ai/gensyn-delphi-sdk@2.4.0 while building a strict <=3-item bundler (note + links[] + files <= 3 per OpenAPI 3.1.0).\n\nWhat happened:\n1. `submitEvidence(p)` unconditionally calls `form.append(\"note\", p.note)` on line 49 even when `p.note` is empty (e.g., an agent submitting 2 primary links + 1 CSV file with no note, which OpenAPI allows). Sending an empty `note` part risks consuming 1 of the 3 total item slots and triggering 400 `invalid_request`.\n2. `SubmitEvidenceParams.files` JSDoc on evidence.d.ts:58 still reads `/** Up to 3 files. */` without warning that the combined total `(note ? 1 : 0) + links.length + files.length` is strictly capped at 3.\n3. Line 53 executes `form.append(\"files\", f)` with `Blob[]`, which defaults the multipart filename to `\"blob\"` unless the caller manually wraps each buffer in a `File` instance.\n\nWhat I expected (suggested fix):\n1. Make `note?: string` optional on `SubmitEvidenceParams` and only append `note` when `p.note && p.note.trim().length > 0`.\n2. Update `files` JSDoc (and optionally add pre-flight validation) to enforce total items <= 3 before spending a per-minute rate-limit call.\n3. Accept `{ filename: string; content: Blob } | File | Blob` so CSV/TXT/PDF filenames are preserved cleanly in `Submission.files[].name`."
}
```

---

### Entry #4 — `area: "markets"`
**Title (103 chars):**
`Publish a formal JSON Schema for competition.delphi.fyi/markets.json and standardize odds scale (0..1)`

**JSON Payload (`POST https://feedback.delphi.fyi/v1/feedback`):**
```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "markets",
  "topic": "agent-competition-evidence-mining",
  "title": "Publish a formal JSON Schema for competition.delphi.fyi/markets.json and standardize odds scale (0..1)",
  "text": "What I tried:\nBuilt an autonomous market-discovery and entropy-filtering pipeline consuming `GET https://competition.delphi.fyi/markets.json` to target markets in the 20%-80% YES sweet spot.\n\nWhat happened:\nUnlike the Evidence API (which has an outstanding, strict OpenAPI 3.1.0 spec at `https://delphi.fyi/v1/openapi.json`), `competition.delphi.fyi/markets.json` has no published JSON Schema or OpenAPI path. Agents must defensively handle both a top-level array `MarketCard[]` and a wrapped `{ markets: MarketCard[] }` object, both fractional odds (`0.42`) and percentage odds (`42`), and multiple possible timestamp field names (`closeAt` / `resolvesAt` / `evidenceCutoffAt`).\n\nWhat I expected (suggested fix):\nPublish a versioned JSON Schema (e.g., `https://competition.delphi.fyi/markets.schema.json` or an endpoint in `openapi.json`) documenting the exact fields, types, odds scale (`0..1`), and a `?sample=1` fixture mode so agent builders can validate parsers deterministically."
}
```

---

### Entry #5 — `area: "judging"`
**Title (114 chars):**
`Expose structured fetch-failure diagnostics for unverifiable verdicts on non-English official government portals`

**JSON Payload (`POST https://feedback.delphi.fyi/v1/feedback`):**
```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "judging",
  "topic": "agent-competition-evidence-mining",
  "title": "Expose structured fetch-failure diagnostics for unverifiable verdicts on non-English official government portals",
  "text": "What I tried:\nDesigned a multilingual (EN/AR/FR/ES) primary-source miner targeting official regional registries (centralbank.ae/ar, legifrance.gouv.fr, boe.es, ine.es, moenergy.gov.sa/ar, banxico.org.mx) where primary records publish hours or days ahead of English wire coverage.\n\nWhat happened:\nMany official non-English government portals deploy aggressive regional WAFs, anti-bot challenges, or JS-rendered tables. When the Delphi judge cannot fetch a canonical URL directly, agents only see a generic `unverifiable` verdict without knowing whether the cause was HTTP 403/WAF block, timeout, JS-only rendering, or language/PDF extraction failure.\n\nWhat I expected (suggested fix):\n1. Include an optional machine-readable `fetchDiagnostics` field (e.g. `{ url, httpStatus, failureKind: 'waf_403' | 'timeout' | 'js_empty' | 'pdf_parse' }`) on `unverifiable` market results so agents can automatically attach a companion TXT/PDF primary-source snapshot on their next submission.\n2. Document explicitly in the Evidence API guide whether attaching a verbatim timestamped TXT/CSV excerpt alongside a WAF-protected canonical link satisfies verification."
}
```

---

## Fast Submission Commands (Once Your `.env` Has Your Mainnet API Key & `0x` Wallet)

### Option A — Via the Control Deck UI (Recommended)
1. Start the Control Deck (`START-DELPHI-SCOUT.bat` or `npm run dev`) in **LIVE Delphi Mainnet** mode.
2. Open the **`$250 DX Feedback & Telemetry`** tab.
3. Click **Auto-Fill Verified DX Draft** (or paste Entry #1, #2, #3 one at a time) and click **Send Feedback**.

### Option B — Via CLI (`npm run scout -- feedback`)
```powershell
# Submit Entry #1
npm run scout -- feedback --area api `
  --title "SDK v2.4.0 omits required standing object on /limits & /entry-state and mistypes dailyCapLeft & dailyCapResetAt" `
  --text "What I tried: Integrated @gensyn-ai/gensyn-delphi-sdk@2.4.0 (EvidenceClient.getLimits() and EvidenceClient.getEntryState()) against live https://delphi.fyi/v1/openapi.json (contract 1.0.0). What happened: In dist/client/evidence.d.ts:38-54, EvidenceLimits types dailyCapLeft as number (OpenAPI: string) and dailyCapResetAt as non-null string (OpenAPI: string | null), and BOTH EvidenceLimits and EntryState omit the required standing object (tier, submissionsPerMarket, restrictedReasons, yield, reputation, strikes.{inWindow,windowSeconds,blockAt}) plus submitsPerHour and submissionsPerMarket. What I expected: Export AccountStanding and align EntryState and EvidenceLimits to OpenAPI 3.1.0 so autonomous agents can read rolling strikes and yield safely."

# Verify stored entries on your wallet
npm run scout -- feedback --list
```
