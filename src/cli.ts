import { ConfigStore } from "./config.js";
import { DelphiApiError, DelphiScoutClient } from "./delphi/client.js";
import { EvidenceMiningPipeline } from "./mining/pipeline.js";
import { FrictionLogger } from "./telemetry/frictionLogger.js";
import { EvidenceLogStore } from "./tracker/evidenceLog.js";
import type { FeedbackArea } from "./types.js";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}
function has(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "status";
  const config = new ConfigStore();
  if (has("demo")) config.update({ mode: "demo" });
  if (has("live")) config.update({ mode: "live" });

  const cfg = config.getInternal();
  const friction = new FrictionLogger(cfg.frictionLogPath);
  const evidenceLog = new EvidenceLogStore(cfg.evidenceLogPath);
  const client = new DelphiScoutClient(config, friction);
  const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);

  const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

  switch (command) {
    case "status": {
      const qual = await pipeline.getQualificationProgress();
      let limits = null;
      let terms = null;
      try {
        limits = (await client.getLimits()).data;
      } catch {
        // Live mode without key
      }
      try {
        terms = (await client.getTerms()).data;
      } catch {
        // Live mode without key
      }
      print({
        config: config.getPublic(),
        limits,
        terms,
        qualification: qual,
        telemetry: friction.summarize(),
      });
      return;
    }

    case "markets": {
      const res = await client.listMarkets();
      print(res);
      return;
    }

    case "limits": {
      print(await client.getLimits());
      return;
    }

    case "terms": {
      if (has("accept")) {
        const version = arg("version");
        if (!version) throw new Error("--version <termsVersion> is required with --accept.");
        print(await client.acceptTerms(version));
      } else {
        print(await client.getTerms());
      }
      return;
    }

    case "mine": {
      const marketAddr = arg("market");
      const autoSubmit = has("auto-submit");
      if (marketAddr) {
        const { markets } = await client.listMarkets();
        const found = markets.find((m) => m.address.toLowerCase() === marketAddr.toLowerCase());
        if (!found) throw new Error(`Market ${marketAddr} not found.`);
        print(await pipeline.scoutMarket(found, { autoSubmit }));
      } else {
        print(await pipeline.runScoutSweep({ autoSubmit, maxPerMarket: Number(arg("max") ?? 2) }));
      }
      return;
    }

    case "demo-run": {
      config.update({ mode: "demo" });
      client.simulator.reset(true);
      const sweep = await pipeline.runScoutSweep({ autoSubmit: true, maxPerMarket: 2 });
      print({
        message: "Completed Safe Dry-Run / Demo Qualification Sprint across EN/AR/FR/ES primary records.",
        ...sweep,
        telemetry: friction.summarize(),
      });
      return;
    }

    case "feedback": {
      if (has("list")) {
        print(await client.listFeedback());
        return;
      }
      if (has("draft")) {
        print(friction.generateFeedbackDraft());
        return;
      }
      const area = (arg("area") ?? "api") as FeedbackArea;
      const text = arg("text");
      const title = arg("title");
      const wallet = arg("wallet") ?? cfg.walletAddress;
      if (!text) throw new Error("--text is required (or pass --draft or --list).");
      if (!wallet) throw new Error("--wallet or DELPHI_WALLET_ADDRESS is required.");
      print(
        await client.submitFeedback({
          wallet,
          area,
          text,
          title,
          marketId: arg("market"),
          submissionId: arg("submission"),
        }),
      );
      return;
    }

    default: {
      console.log(
        [
          "TriLingual Evidence Scout CLI",
          "Usage:",
          "  npm run scout -- status [--demo|--live]",
          "  npm run scout -- markets [--demo|--live]",
          "  npm run scout -- limits [--demo|--live]",
          "  npm run scout -- terms [--accept --version <v>]",
          "  npm run scout -- mine [--market 0x...] [--auto-submit] [--max 2]",
          "  npm run scout -- demo-run",
          "  npm run scout -- feedback --draft | --list | --area api --title \"...\" --text \"...\"",
        ].join("\n"),
      );
    }
  }
}

main().catch((err) => {
  if (err instanceof DelphiApiError) {
    console.error(
      JSON.stringify(
        {
          error: {
            status: err.status,
            code: err.code,
            message: err.message,
            field: err.field,
            retryable: err.retryable,
            retryAfterSeconds: err.retryAfterSeconds,
            limit: err.limit,
            terms: err.terms,
          },
          requestId: err.requestId,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
