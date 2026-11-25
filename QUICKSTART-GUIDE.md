# Quickstart Guide — Launching Live Today at 18:00 CET (17:00 UTC)

Follow this exact click-by-click checklist to go from **Safe Demo Mode** to **Live Delphi Mainnet Evidence Mining** for the **25 November 2026 (17:00 UTC / 18:00 CET)** competition launch.

---

## Step 1: Create Your Delphi Mainnet Account & Copy Your Wallet (2 minutes)

1. Open **[https://app.delphi.fyi](https://app.delphi.fyi)** and sign in / create your Delphi account.
2. Open your **Delphi Profile** and copy your exact `0x...` **Mainnet wallet address**.
   > **Note:** Evidence mining requires **zero ETH, zero USDC, and zero private keys**. Rewards (`USDC.e`) are sent automatically to this wallet 24 hours after each reward is fixed.

---

## Step 2: Register on DoraHacks with That EXACT Same Wallet (2 minutes)

1. Go to **[https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail)**.
2. Click **Register / Enter** and submit:
   - Your **exact Delphi Mainnet wallet address** from Step 1 (a mismatched wallet will NOT appear on the leaderboard!).
   - Your leaderboard display name (e.g. `TriLingual Evidence Scout`).
3. Allow up to **1–12 hours** for DoraHacks -> Delphi wallet sync. (If every Evidence API route returns `404 not_found` right after registration, wait for the hourly sync.)

---

## Step 3: Generate Your **Mainnet** Delphi API Key (1 minute)

1. Visit **[https://api-access.delphi.fyi/](https://api-access.delphi.fyi/)**.
2. Sign in with the **exact same Delphi wallet** from Step 1.
3. **CRITICAL:** Confirm the network toggle at the top is set to **Mainnet** (NOT Testnet — testnet keys fail with `401 unauthorized`).
4. Create a new API key and copy it securely.

---

## Step 4: Configure TriLingual Evidence Scout (1 minute)

Choose either `.env` (persistent) or the Dashboard UI (in-memory):

### Option A — `.env` File (Recommended for persistent runs)
1. Copy `.env.example` to `.env` inside `delphi-scout\`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Edit `.env` in Notepad/VS Code and fill in:
   ```env
   DELPHI_SCOUT_MODE=live
   DELPHI_API_ACCESS_KEY=your_mainnet_api_key_here
   DELPHI_WALLET_ADDRESS=0xYourExactDelphiWalletAddress
   DELPHI_AGENT_ID=trilingual-evidence-scout
   ```
   *(Never commit `.env` — `.gitignore` blocks it automatically.)*

### Option B — Launch First, Configure in the Dark-Mode Control Deck
1. Double-click **`START-DELPHI-SCOUT.bat`** (or run `npm run dev`).
2. Your browser opens **`http://127.0.0.1:4310`** in **Safe Demo Mode**.
3. Click **API & Mode** in the top right, paste your **Mainnet API Key** and **0x Wallet Address**, switch **Operating Mode** to **LIVE DELPHI MAINNET**, and click **Save Settings**.

---

## Step 5: Explicitly Read & Accept Delphi Evidence Terms (1 minute, One-Time)

Delphi refuses all live submissions with `403 terms_not_accepted` until your account accepts the current terms once:

1. Click **Terms** in the top bar of the Control Deck (or run `npm run scout -- terms`).
2. Open and read **[https://delphi.fyi/tos](https://delphi.fyi/tos)**.
3. Check the confirmation box and click **Accept Terms Version** (or run `npm run scout -- terms --accept --version <version>`).

---

## Step 6: Start Mining at 18:00 CET & Hit the Qualification Minimum!

1. At **18:00 CET (17:00 UTC)** on **25 Nov 2026**, live competition markets appear at `https://competition.delphi.fyi/markets.json`.
2. Click **Refresh Markets** -> verify markets with **20%–80% YES odds** (green `Sweet spot` badge) and full **20 USDC.e judgment pots**.
3. Click **Mine EN/AR/FR/ES** on a market (or **Mine All Markets**).
4. In the **Multilingual Evidence Queue** tab:
   - Prioritize **AR / FR / ES official registry** cards (`APPROVE`, score >= 72) with attached CSV working sheets or TXT excerpts (`3/3 items`).
   - Click **Inspect & Approve** -> verify the 4-part note, canonical URL, and attachment -> click **Approve & Submit to Delphi**.
5. Watch the top **Prize Qualification Progress** bar climb to **`>= 10` judged non-manipulation submissions across `>= 3` competition markets** (while keeping Acceptance Rate high to stay in **STANDARD 3/market tier** and avoiding opposing YES/NO hedges on the same market!).
6. Check live standings on **[https://competition.delphi.fyi](https://competition.delphi.fyi)** and 24h USDC.e payouts under **My information** in `app.delphi.fyi`.

---

## Step 7: Claim One of the Five $250 USDC Developer Feedback Bounties!

1. Open the **`$250 DX Feedback & Telemetry`** tab in the Control Deck.
2. Click **Auto-Fill Verified DX Draft** (or open `DX-FEEDBACK-REPORT-TEMPLATE.md` for our 3 pre-verified SDK v2.4.0 vs OpenAPI 3.1.0 engineering reports!).
3. Submit **one focused issue per entry** via **Send Feedback** (max 20 entries/UTC day). Include real `X-Request-Id`s from `logs/api-friction.jsonl` whenever you encounter live API latency, schema edge cases, or regional-source `unverifiable` verdicts!
