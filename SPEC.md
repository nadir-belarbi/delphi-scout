# SPEC.md — Delphi Evidence Scout Hardening & Feedback Logger (Rank #1)

## 1. Objective & Competition Rules
Harden the existing `delphi-scout` pipeline for zero-downtime live submission to **Delphi Agent Arena: Evidence Mining** (closing Dec 11, 2026, 17:00 UTC) so it reliably qualifies for the **$7,250 USDC** pool, daily `USDC.e` judgment rewards, and **5x $250 Feedback Bounties**:
- Must reach **>=10 judged submissions across >=3 distinct competition markets**.
- Enforce **max 3 submissions per market** and deduplicate claims so the agent never repeats already-submitted evidence (repeats earn 0).
- Never submit conflicting evidence for both sides of the same market (cancels out in ranking).
- Bind the exact same `0x` wallet address used on Delphi and DoraHacks.

## 2. Hard Architecture & Zero-Bloat Rules
- Inspect existing repo files (`QUICKSTART-GUIDE.md`, `package.json` or `pyproject.toml`, and existing adapters) FIRST—do NOT rewrite working adapters or install unnecessary packages.
- Max 3 modified/added source files.
- Single verify command: use existing `npm run verify` or `pytest -q` (or wire `"verify"` into `package.json` / `pyproject.toml` if missing) — must exit 0 with zero skipped tests.
- Never log or expose private keys, API keys, or `.env` values.

## 3. Milestones
- **M1 (Audit + SDK Findings Logger + Market Guard):**
  1. Audit `QUICKSTART-GUIDE.md` and wallet/API config to confirm identical `0x` wallet binding and safe `.env` handling.
  2. Add a lightweight append-only JSONL logger (`logs/sdk-findings.jsonl`) capturing timestamp, market ID, endpoint, HTTP status, request ID, latencyMs, and any rate-limit or schema errors.
  3. Add/verify market-cap guardrails (`<=3` submissions per market, `>=3` distinct markets, single-side stance lock per market).
  4. Write >=4 unit tests covering JSONL logging (success + HTTP 429/5xx error without crashing) and market cap/stance rules. Run verify command to exit code 0.
- **M2 (Dry-Run & Coverage Verification):**
  1. Add a `--dry-run` mode/script that executes 1 full evidence cycle with zero live spend and outputs market diversity status (`>=3` markets).
  2. Run full verify command to exit code 0.
- **M3 (Adversarial Audit & Launch Checklist):**
  1. Run `bug-auditor` across all touched files and fix any FAIL item.
  2. Output a concise 5-line operator checklist to launch the live daemon today.
