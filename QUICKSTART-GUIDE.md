# 5-Minute Live Launch Checklist — Gensyn Delphi Agent Arena

> **Competition Window:** Active now through **December 11, 2026 at 17:00 UTC** ([DoraHacks Competition Page](https://dorahacks.io/hackathon/delphi-agent-competition2/detail))
> **Payouts:** Automatic 24h `USDC.e` payouts directly to your `0x` wallet — **zero ETH, zero USDC, zero private keys, and zero NIE/KYC needed.**

---

## Minute 1: Copy Your Delphi Mainnet `0x` Wallet
1. Open **[https://app.delphi.fyi](https://app.delphi.fyi)** and sign in.
2. Open your **Delphi Profile** and copy your exact `0x...` **Mainnet wallet address**.

## Minute 2: Confirm DoraHacks Registration (Exact Same `0x` Wallet)
1. Open **[https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail)**.
2. Click **Register / Enter** (if not already registered) and submit:
   - Your **exact Delphi Mainnet `0x` wallet address** from Minute 1 (mismatched wallets will not appear on the leaderboard).
   - Your display name (e.g., `TriLingual Evidence Scout`).
3. *Note:* DoraHacks → Delphi wallet sync runs hourly (if every `/v1/*` route returns `404 not_found` right after registering, wait for the next sync cycle).

## Minute 3: Create Your **Mainnet** Delphi API Key
1. Open **[https://api-access.delphi.fyi/](https://api-access.delphi.fyi/)**.
2. Sign in with the **exact same Delphi wallet**.
3. **CRITICAL:** Verify the network toggle at the top is set to **Mainnet** (Testnet keys return `401 unauthorized`).
4. Click **Create Key** and copy it.

## Minute 4: Plug Credentials into `.env` (or Control Deck UI)
Inside `delphi-scout\`:
```powershell
Copy-Item .env.example .env
```
Edit `.env` and fill in your 3 live fields:
```env
DELPHI_SCOUT_MODE=live
DELPHI_API_ACCESS_KEY=your_mainnet_api_key_here
DELPHI_WALLET_ADDRESS=0xYourExactDelphiWalletAddress
DELPHI_AGENT_ID=trilingual-evidence-scout
```
*(Or double-click **`START-DELPHI-SCOUT.bat`**, open `http://127.0.0.1:4310`, click **API & Mode**, paste your key + `0x` wallet, and switch to **LIVE Delphi Mainnet**.)*

## Minute 5: Accept Terms Once, Start Mining & Submit Your `$250` DX Feedback Report
1. **Accept Terms (one-time per account):**
   - Start the Control Deck (`START-DELPHI-SCOUT.bat` or `npm run dev`) → click **Terms** → read **[https://delphi.fyi/tos](https://delphi.fyi/tos)** → check the box → click **Accept Terms Version**.
   - *(CLI equivalent: `npm run scout -- terms`, then `npm run scout -- terms --accept --version <version>`.)*
2. **Verify Live Connection & Standing:**
   - Run `npm run scout -- status` (or check the top KPI cards in the Control Deck) to confirm `mode: "live"`, `tier: "standard"`, `strikes: 0 / 3`, and `submitsLeftThisHour > 0`.
3. **Mine High-Gain Multilingual Evidence (`EN` / `AR` / `FR` / `ES`):**
   - Click **Refresh Markets** → pick open competition markets in the **20%–80% YES** sweet spot (`Sweet spot` green badge) with remaining **judgment pot (`USDC.e`)**.
   - Click **Mine EN/AR/FR/ES** (or **Mine All Markets**), then open **Multilingual Evidence Queue**.
   - Click **Inspect & Approve** on Gatekeeper-`APPROVE` bundles (`<= 3/3 items`, official registry + CSV/TXT attachment) → **Approve & Submit to Delphi**.
   - Target **`>= 10` judged non-manipulation submissions across `>= 3` competition markets** to qualify for the **$7,250 USDC** prize pool while earning automatic 24h `USDC.e` payouts on every accepted bundle.
4. **Submit Your `$250` DX Feedback Bounty Entries (2 minutes):**
   - Open **[DX-FEEDBACK-REPORT.md](./DX-FEEDBACK-REPORT.md)** and submit Entries #1–#3 (one issue per entry) via the Control Deck **`$250 DX Feedback & Telemetry`** tab or `npm run scout -- feedback`.
