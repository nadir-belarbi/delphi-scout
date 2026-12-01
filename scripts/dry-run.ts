import { ConfigStore } from "../src/config.js";
import { DelphiScoutClient } from "../src/delphi/client.js";
import {
  formatDryRunReport,
  runDryRunCoverageCycle,
} from "../src/gatekeeper/marketGuard.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import { sanitizeFindingText } from "../src/telemetry/sdkFindingsLogger.js";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const config = new ConfigStore();
  if (has("demo")) config.update({ mode: "demo" });
  if (has("live")) config.update({ mode: "live" });

  const cfg = config.getInternal();
  const friction = new FrictionLogger(cfg.frictionLogPath);
  const evidenceLog = new EvidenceLogStore(cfg.evidenceLogPath);
  const client = new DelphiScoutClient(config, friction);
  const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);

  const maxMarkets = Number(arg("max-markets") ?? 15);
  const maxPerMarket = Number(arg("max-per-market") ?? 2);

  const dorahacksWalletAddress = (
    process.env.DORAHACKS_WALLET_ADDRESS || cfg.walletAddress
  ).trim();

  const report = await runDryRunCoverageCycle(
    {
      mode: cfg.mode,
      walletAddress: cfg.walletAddress,
      dorahacksWalletAddress,
      runScoutSweep: (opts) => pipeline.runScoutSweep({ ...opts, autoSubmit: false }),
      listMarkets: async () => (await client.listMarkets()).markets,
      listSubmissions: async () => {
        try {
          return (await client.listSubmissions({ limit: 100 })).data.items;
        } catch (err) {
          void err;
          return [];
        }
      },
      getLimits: async () => {
        try {
          return (await client.getLimits()).data;
        } catch (err) {
          void err;
          return null;
        }
      },
      getCandidates: () => pipeline.getCandidates(),
      getLocalLogEntries: () => evidenceLog.getAll(cfg.mode, 500),
    },
    {
      maxMarkets: Number.isFinite(maxMarkets) && maxMarkets > 0 ? maxMarkets : 15,
      maxPerMarket: Number.isFinite(maxPerMarket) && maxPerMarket > 0 ? maxPerMarket : 2,
    },
  );

  if (has("json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDryRunReport(report));
  }

  if (process.env.DORAHACKS_WALLET_ADDRESS && !report.walletValid) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const msg = sanitizeFindingText(err instanceof Error ? err.message : String(err)) ?? "Dry-run failed";
  console.error(msg);
  process.exit(1);
});
