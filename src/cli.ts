import { CatalystClockAutopilot } from "./autopilot/catalystClock.js";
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
      if (autoSubmit && cfg.mode === "live") {
        throw new Error(
          "Direct `mine --auto-submit` is disabled in live mode to protect account standing. Use `autopilot --live` or review via Control Deck.",
        );
      }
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

    case "dry-run": {
      const report = await pipeline.runDryRunReport();
      console.log(
        `\nDRY-RUN REPORT (ZERO live submissions) — Open markets: ${report.totalOpenMarkets} | Adapter matched: ${report.adapterMatchedMarkets} | Would submit: ${report.wouldSubmitCount}\n`,
      );
      const matchedOnly = has("all") ? report.rows : report.rows.filter((r) => r.adapterId !== "NONE");
      console.table(
        matchedOnly.map((r) => ({
          Market: r.question.slice(0, 48),
          YES: `${r.yesPct}%`,
          Adapter: r.adapterId,
          Dir: r.direction,
          Conf: r.confidence,
          "Est Δ": `${r.estimatedShiftPp}pp`,
          Audit: r.auditDecision,
          Gate: `${r.gatekeeperVerdict}(${r.gatekeeperScore})`,
          CSV: r.hasCsv ? "Y" : "N",
          Submit: r.wouldSubmit ? "YES" : "NO",
          Reason: r.reason.slice(0, 52),
        })),
      );
      if (has("json")) print(report);
      return;
    }

    case "outcome-report": {
      await pipeline.syncRecentVerdicts();
      print({
        adapters: pipeline.adapterRegistry.listAdapters(),
        outcomes: pipeline.outcomeLoop.summarize(),
        scorecard: pipeline.adapterScorecard.summarize(),
      });
      return;
    }

    case "autopilot": {
      const isDry = has("dry");
      const rawInterval = Number(arg("interval") ?? 15);
      const interval = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 15;
      const rawMaxPerCycle = Number(arg("max-per-cycle") ?? 2);
      const maxPerCycle = Number.isFinite(rawMaxPerCycle) && rawMaxPerCycle > 0 ? rawMaxPerCycle : 2;
      const autopilot = new CatalystClockAutopilot(config, client, pipeline, {
        onCycleLog: (summary) => {
          console.log(
            `[${summary.finishedAt}] Cycle #${summary.cycleNumber} (${summary.mode.toUpperCase()}) -> ${summary.outcome}: ${summary.message}`,
          );
          if (summary.picks.length > 0) {
            console.table(
              summary.picks.map((p) => ({
                Adapter: p.adapterId,
                Dir: p.direction,
                "Model/Mkt": `${p.modelProbPct}%/${p.marketProbPct}%`,
                "ExpNats": p.expectedNats,
                Priority: p.priorityScore,
                Gate: `${p.gatekeeperVerdict}(${p.gatekeeperScore})`,
                SelfCrowd: p.selfCrowdScore,
                ExtRisk: p.externalCrowdRisk,
                AutoSub: p.wouldSubmit ? "YES" : "NO",
                Market: p.marketQuestion.slice(0, 38),
                Reason: p.reason.slice(0, 44),
              })),
            );
          }
        },
      });

      const upcoming = autopilot.getUpcomingCatalysts().slice(0, 5);
      console.log("\n=== CATALYST-CLOCK SNIPER AUTOPILOT ===");
      console.log(`Mode: ${cfg.mode.toUpperCase()} | Dry-Run: ${isDry ? "YES (0 submissions)" : "NO (LIVE AUTO-SUBMIT)"}`);
      console.log("Next 5 UTC Catalyst Burst Windows:");
      for (const u of upcoming) {
        console.log(
          `  - ${u.triggerAtUtc.slice(0, 16)}Z [${u.inBurstNow ? "BURST ACTIVE NOW" : `in ${Math.round(u.minutesUntilTrigger)}m`}] ${u.label} (${u.adapterIds.join(", ")})`,
        );
      }
      console.log("");

      if (isDry) {
        const summary = await autopilot.runCycle({ dryRun: true });
        if (summary.picks.length > 0) {
          console.log("\n--- Top Candidate CSV Previews ---");
          for (const p of summary.picks.slice(0, 3)) {
            const cand = pipeline.getCandidate(p.candidateId);
            const csv = cand?.attachments.find((a) => a.contentType === "text/csv");
            console.log(`\n[${p.adapterId}] ${p.marketQuestion}`);
            console.log(`  expectedNats=${p.expectedNats} | priorityScore=${p.priorityScore} | Gate=${p.gatekeeperScore} (${cand?.gatekeeper.verdict}) | 60m Δ=${p.deltaProb60mPp}pp | selfCrowd=${p.selfCrowdScore} | extRisk=${p.externalCrowdRisk} | AutoSub=${p.wouldSubmit ? "YES" : "NO"}`);
            if (csv && typeof csv.content === "string") {
              console.log(csv.content.split(/\r?\n/).slice(0, 5).map((l) => `    ${l}`).join("\n"));
            }
          }
        }
        return;
      }

      console.log(`Starting persistent daemon (background: ${interval}m | burst: 5s | max/cycle: ${maxPerCycle} | reserve: 2/5 hourly slots for bursts). Press Ctrl+C to stop.\n`);
      process.on("unhandledRejection", (reason) => {
        console.error(
          `[${new Date().toISOString()}] FATAL unhandledRejection:`,
          reason instanceof Error ? reason.stack ?? reason.message : String(reason),
        );
        autopilot.stop();
        process.exit(1);
      });
      process.on("uncaughtException", (err) => {
        console.error(
          `[${new Date().toISOString()}] FATAL uncaughtException:`,
          err.stack ?? err.message,
        );
        autopilot.stop();
        process.exit(1);
      });
      autopilot.start({
        backgroundIntervalMinutes: interval,
        maxSubmitPerCycle: maxPerCycle,
        runImmediately: true,
        keepAlive: true,
      });
      await new Promise<void>((resolve) => {
        const shutdown = (sig: string) => {
          console.log(`\nReceived ${sig} — stopping Autopilot cleanly...`);
          autopilot.stop();
          resolve();
        };
        process.once("SIGINT", () => shutdown("SIGINT"));
        process.once("SIGTERM", () => shutdown("SIGTERM"));
      });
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
