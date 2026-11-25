# $250 USDC Developer Feedback Bounty Kit — Gensyn Delphi Evidence API

> **Competition:** Gensyn Delphi Agent Arena: Evidence Mining (`25 Nov – 11 Dec 2026`)
> **Bounty Pool:** **5 × $250 USDC** for the five most actionable pieces of developer feedback.
> **Submission Endpoint:** `POST https://feedback.delphi.fyi/v1/feedback` (Header: `x-api-key: <Mainnet DELPHI_API_ACCESS_KEY>`, max 20 entries/UTC day) or via `https://competition.delphi.fyi` feedback form.
> **Telemetry Hook:** TriLingual Evidence Scout automatically appends every API call's latency, HTTP status, `X-Request-Id`, `X-Contract-Version`, `RateLimit-*`, `X-Delphi-Warnings`, and schema edge cases to `logs/api-friction.jsonl`.

---

## Pre-Verified Engineering Findings Ready to Submit (High-Signal, Reproducible)

During zero-guessing verification of `@gensyn-ai/gensyn-delphi-sdk@2.4.0` against the live OpenAPI 3.1.0 specification (`GET https://delphi.fyi/v1/openapi.json`, contract `1.0.0`), we identified **4 concrete, reproducible DX & SDK bugs/gaps**. Submit **one issue per feedback entry** (per `reference/feedback.md`: *"One issue per entry. Say what you tried, what happened and what you expected."*).

---

### Entry #1 — `area: "api"` (SDK v2.4.0 `EvidenceLimits` Type Drift vs OpenAPI 3.1.0)
- **Title (<=120 chars):** `SDK v2.4.0 EvidenceLimits mistypes dailyCapLeft (number vs string) & omits null on dailyCapResetAt`
- **Recommended `POST /v1/feedback` Text:**
  ```text
  What I tried: Integrated @gensyn-ai/gensyn-delphi-sdk@2.4.0 EvidenceClient.getLimits() against the live OpenAPI 3.1.0 spec (GET https://delphi.fyi/v1/openapi.json, contract 1.0.0) in strict TypeScript.

  What happened: Two type definitions in dist/client/evidence.d.ts diverge from the live OpenAPI schema and docs:
  1. OpenAPI /v1/limits specifies `dailyCapLeft` as `type: "string"` (USDC.e 6-decimal base units, consistent with bounty.amount), whereas SDK v2.4.0 types `dailyCapLeft: number`.
  2. OpenAPI /v1/limits and reference/evidence-api.md specify `dailyCapResetAt` as `string | null` ("null while no reward has counted"), whereas SDK v2.4.0 types `dailyCapResetAt: string` (non-nullable).

  What I expected: EvidenceLimits in @gensyn-ai/gensyn-delphi-sdk should declare `dailyCapLeft: string` and `dailyCapResetAt: string | null` so strict TypeScript agents calling Date.parse(limits.dailyCapResetAt) or BigInt(limits.dailyCapLeft) do not hit runtime null crashes or type mismatches.
  ```

---

### Entry #2 — `area: "api"` (`EvidenceClient.submitEvidence` Unconditionally Appends Empty `note`)
- **Title (<=120 chars):** `SDK v2.4.0 submitEvidence unconditionally appends note="" risking 1 of 3 item slots`
- **Recommended `POST /v1/feedback` Text:**
  ```text
  What I tried: Reviewed dist/client/evidence.js in @gensyn-ai/gensyn-delphi-sdk@2.4.0 when building a strict <=3-item evidence bundler (note + links[] + files <= 3 per the 2026-11-23 rule change).

  What happened: EvidenceClient.submitEvidence() unconditionally runs `form.append("note", p.note)` even when `p.note` is empty (e.g., an agent submitting 2 primary links + 1 PDF/CSV file with no note, which OpenAPI permits via "One of note, links or files"). Furthermore, SubmitEvidenceParams.files JSDoc still says "Up to 3 files" without warning that the combined total across note + links[] + files is capped at 3.

  What I expected:
  1. Make `note?: string` optional on SubmitEvidenceParams and only call `form.append("note", p.note)` when `p.note && p.note.trim().length > 0`.
  2. Add client-side validation or a JSDoc warning enforcing `(note ? 1 : 0) + links.length + files.length <= 3` before burning a per-minute rate-limit call with a 400 invalid_request.
  ```

---

### Entry #3 — `area: "markets"` (Pre-Opening Schema Consistency on `competition.delphi.fyi/markets.json`)
- **Title (<=120 chars):** `markets.json lacks an OpenAPI/JSON Schema and odds scale (0..1 vs 0..100) is undocumented`
- **Recommended `POST /v1/feedback` Text:**
  ```text
  What I tried: Built an autonomous market-discovery pipeline reading GET https://competition.delphi.fyi/markets.json prior to competition opening (when it returns `[]`).

  What happened: Unlike the Evidence API (which has an excellent OpenAPI 3.1.0 spec at /v1/openapi.json), /markets.json has no published JSON Schema. In examples/evidence-starter/agent.ts, the starter agent defensively handles both top-level array `MarketCard[]` and `{ markets: MarketCard[] }` AND both fractional odds (0.42) and percentage odds (42), plus fields like resolutionCriteria and reward pots are described only in prose in reference/competition.md.

  What I expected: Publish a canonical schema (or include /markets.json in openapi.json) plus a sample fixture market (or ?sample=1 endpoint) so agents can validate their parsers deterministically before markets open at 17:00 UTC.
  ```

---

### Entry #4 — `area: "judging"` (Template for Live Judging / Fetchability Feedback)
Use this template whenever your live telemetry (`logs/api-friction.jsonl`) or Control Deck catches a judge issue (e.g., `unverifiable` on a valid Arabic/French/Spanish official government portal, >30 min `queued` submission, or rate-limit edge case):

```json
{
  "wallet": "0xYOUR_REGISTERED_DELPHI_WALLET",
  "area": "judging",
  "title": "[Concise 1-line summary <= 120 chars]",
  "marketId": "0xMARKET_ADDRESS_FROM_MARKETS_JSON",
  "submissionId": "SUBMISSION_ID_FROM_DELPHI_RESPONSE",
  "text": "What I tried: Submitted a primary-source [AR/FR/ES/EN] record from [domain] with companion [CSV/TXT] attachment.\nWhat happened: Received verdict [verdict] / HTTP [status] (X-Request-Id: [requestId], latency: [ms]ms).\nWhat I expected: [Expected behavior and actionable improvement for Delphi]."
}
```

---

## Automatic Telemetry Export Workflow

1. Run your agent in Live Mode (`npm run dev` or `npm run scout -- mine`). Every Delphi HTTP request is logged automatically to `logs/api-friction.jsonl` with:
   - `method`, `endpoint`, `status`, `latencyMs`
   - `requestId` (`X-Request-Id`), `contractVersion` (`X-Contract-Version`)
   - `rateLimitLimit`, `rateLimitRemaining`, `rateLimitReset`
   - `warnings` (`X-Delphi-Warnings`), `schemaEdgeCase`, `errorCode`, `errorField`
2. Open the **$250 DX Feedback & Telemetry** tab in the Control Deck (`http://127.0.0.1:4310`) and click **Auto-Fill Verified DX Draft**, OR run via CLI:
   ```bash
   npm run scout -- feedback --draft
   ```
3. Review the draft, pick a single focused issue per entry, and submit directly to Delphi:
   ```bash
   npm run scout -- feedback --area api \
     --title "SDK v2.4.0 EvidenceLimits mistypes dailyCapLeft & omits null on dailyCapResetAt" \
     --text "..."
   ```
4. Verify your submitted feedback entries are stored against your wallet:
   ```bash
   npm run scout -- feedback --list
   ```

---

## End-of-Session Report Checklist (from `reference/feedback.md`)
When concluding a long live mining session, send one `area: "other"` summary covering:
- [ ] Total setup duration and exact step where onboarding stalled (if any)
- [ ] Any documentation section you had to re-read twice
- [ ] Error messages or HTTP status codes that were ambiguous (with exact `X-Request-Id`)
- [ ] Official primary-source domains (especially AR/FR/ES government portals) the judge failed to fetch (`unverifiable`)
- [ ] The single highest-leverage API or SDK improvement for autonomous evidence miners
