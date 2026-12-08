import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ConfigStore } from "../src/config.js";
import { DelphiScoutClient } from "../src/delphi/client.js";
import {
  formatDryRunReport,
  runDryRunCoverageCycle,
  type DryRunCycleDeps,
} from "../src/gatekeeper/marketGuard.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix = "delphi-m2-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const FROZEN_NOW = Date.parse("2026-12-08T12:00:00Z");

function makeMarket(address: string, isCompetitionMarket = true): CompetitionMarket {
  return {
    address,
    question: `Competition market ${address.slice(0, 8)}?`,
    category: "macro",
    status: "open",
    odds: { yes: 0.45, no: 0.55 },
    closeAt: new Date(FROZEN_NOW + 48 * 3_600_000).toISOString(),
    evidenceCutoffAt: new Date(FROZEN_NOW + 36 * 3_600_000).toISOString(),
    resolutionCriteria: "Official primary source release.",
    dataSources: ["https://example.gov/data"],
    judgmentPotUsdc: 25,
    settlementPotUsdc: 50,
    isCompetitionMarket,
  };
}

function makeCandidate(params: {
  id: string;
  marketAddress: string;
  direction: EvidenceDirection;
  note: string;
  url: string;
  score?: number;
}): EvidenceCandidate {
  return {
    id: params.id,
    marketAddress: params.marketAddress,
    marketQuestion: `Market ${params.marketAddress.slice(0, 8)}?`,
    language: "en",
    direction: params.direction,
    adapterId: "pegelonline-rhine-kaub",
    source: {
      id: `src-${params.id}`,
      language: "en",
      title: `Source ${params.id}`,
      publisher: "Official Registry",
      domain: "example.gov",
      url: params.url,
      publishedAt: new Date(FROZEN_NOW - 15 * 60_000).toISOString(),
      retrievedAt: new Date(FROZEN_NOW).toISOString(),
      authorityTier: "official_registry",
      excerpt: params.note,
      englishSummary: params.note,
      keyMetricOrFact: params.note,
      direction: params.direction,
      estimatedShiftPp: 12,
      judgeFetchRisk: "low",
      isLiveFetched: false,
    },
    composedNote: params.note,
    links: [params.url],
    attachments: [],
    resolutionAudit: {
      passed: true,
      sourceAuthority: "Official Registry",
      metric: "river level cm",
      targetDate: "2026-12-10",
      timezone: "UTC",
      roundingRule: "exact",
      ambiguousFields: [],
      traps: [],
    },
    gatekeeper: {
      verdict: "APPROVE",
      totalScore: params.score ?? 88,
      breakdown: {
        authorityScore: 25,
        freshnessScore: 18,
        multilingualEdgeScore: 7,
        calculationEdgeScore: 15,
        marketEntropyScore: 13,
        dedupClearanceScore: 10,
      },
      estimatedConfidenceDeltaPp: 10,
      expectedValueUsdc: 4.5,
      hardBlocks: [],
      warnings: [],
      checks: [],
      bundleItemCount: 2,
    },
    status: "discovered",
    createdAt: new Date(FROZEN_NOW).toISOString(),
  };
}

describe("M2 — Dry-Run Coverage Cycle & Diversity Verification", () => {
  it("runs 1 full Zero-Key Demo Mode dry-run cycle with 0 live spend and >=3 distinct markets", async () => {
    const dir = makeTempDir();
    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "demo",
      DELPHI_EVIDENCE_LOG: path.join(dir, "evidence-log.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "api-friction.jsonl"),
    });
    const friction = new FrictionLogger(config.getInternal().frictionLogPath);
    const evidenceLog = new EvidenceLogStore(config.getInternal().evidenceLogPath);
    const client = new DelphiScoutClient(config, friction);
    const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);

    const beforeSubs = (await client.listSubmissions({ limit: 100 })).data.items.length;

    const report = await runDryRunCoverageCycle({
      mode: config.getInternal().mode,
      walletAddress: config.getInternal().walletAddress,
      runScoutSweep: (opts) => pipeline.runScoutSweep(opts),
      listMarkets: async () => (await client.listMarkets()).markets,
      listSubmissions: async () => (await client.listSubmissions({ limit: 100 })).data.items,
      getLimits: async () => (await client.getLimits()).data,
      getCandidates: () => pipeline.getCandidates(),
      getLocalLogEntries: () => evidenceLog.getAll("demo", 500),
    });

    const afterSubs = (await client.listSubmissions({ limit: 100 })).data.items.length;
    assert.equal(afterSubs, beforeSubs);
    assert.equal(report.dryRun, true);
    assert.equal(report.liveSubmissionsSent, 0);
    assert.ok(report.marketsScanned >= 3);
    assert.ok(report.candidatesDiscovered > 0);
    assert.ok(report.projectedDiversity.distinctMarketsCount >= 3);
    assert.equal(report.meetsDiversityTarget, true);

    const formatted = formatDryRunReport(report);
    assert.ok(formatted.includes("Demo Mode"));
    assert.ok(formatted.includes("ZERO LIVE SPEND"));
    assert.ok(formatted.includes("PASS"));
  });

  it("enforces intra-cycle MarketGuard <=3/market cap and single-side stance lock in dry-run", async () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111");
    const m2 = makeMarket("0x2222222222222222222222222222222222222222");
    const m3 = makeMarket("0x3333333333333333333333333333333333333333");

    const candidates: EvidenceCandidate[] = [
      makeCandidate({
        id: "c1",
        marketAddress: m1.address,
        direction: "yes",
        note: "Alpha hydrological bulletin confirms 12cm rise bearing toward the YES threshold.",
        url: "https://example.gov/alpha-1",
        score: 95,
      }),
      makeCandidate({
        id: "c2",
        marketAddress: m1.address,
        direction: "yes",
        note: "Beta downstream lock closure notice bearing toward the YES threshold.",
        url: "https://example.gov/beta-2",
        score: 93,
      }),
      makeCandidate({
        id: "c3",
        marketAddress: m1.address,
        direction: "yes",
        note: "Gamma snowmelt telemetry report bearing toward the YES threshold.",
        url: "https://example.gov/gamma-3",
        score: 91,
      }),
      makeCandidate({
        id: "c4",
        marketAddress: m1.address,
        direction: "yes",
        note: "Delta fourth release exceeding market cap bearing toward the YES threshold.",
        url: "https://example.gov/delta-4",
        score: 89,
      }),
      makeCandidate({
        id: "c5",
        marketAddress: m1.address,
        direction: "no",
        note: "Epsilon opposing reservoir release bearing toward the NO outcome.",
        url: "https://example.gov/epsilon-5",
        score: 87,
      }),
    ];

    const deps: DryRunCycleDeps = {
      mode: "live",
      walletAddress: "0x1111111111111111111111111111111111111111",
      runScoutSweep: async (opts) => {
        assert.equal(opts.autoSubmit, false);
        return { marketsScanned: 3, candidatesDiscovered: candidates.length, submittedCount: 0 };
      },
      listMarkets: async () => [m1, m2, m3],
      listSubmissions: async () => [],
      getLimits: async () => null,
      getCandidates: () => candidates,
      getLocalLogEntries: () => [],
      nowMs: FROZEN_NOW,
    };

    const report = await runDryRunCoverageCycle(deps);
    assert.equal(report.liveSubmissionsSent, 0);
    assert.equal(report.eligibleCount, 3);
    assert.equal(report.blockedByMarketGuardCount, 2);

    const fourth = report.evaluations.find((e) => e.candidateId === "c4");
    assert.ok(fourth);
    assert.equal(fourth.wouldSubmit, false);
    assert.ok(fourth.guardViolations.includes("MARKET_CAP_REACHED"));

    const opposing = report.evaluations.find((e) => e.candidateId === "c5");
    assert.ok(opposing);
    assert.equal(opposing.wouldSubmit, false);
    assert.ok(opposing.guardViolations.includes("STANCE_CONFLICT"));
  });

  it("reports diversity shortfall when fewer than 3 distinct competition markets are covered", async () => {
    const m1 = makeMarket("0x1111111111111111111111111111111111111111");
    const m2 = makeMarket("0x2222222222222222222222222222222222222222");

    const deps: DryRunCycleDeps = {
      mode: "demo",
      walletAddress: "",
      runScoutSweep: async () => ({ marketsScanned: 2, candidatesDiscovered: 1, submittedCount: 0 }),
      listMarkets: async () => [m1, m2],
      listSubmissions: async () => [],
      getLimits: async () => null,
      getCandidates: () => [
        makeCandidate({
          id: "only-m1",
          marketAddress: m1.address,
          direction: "yes",
          note: "Single market release bearing toward the YES threshold.",
          url: "https://example.gov/only-m1",
        }),
      ],
      getLocalLogEntries: () => [],
    };

    const report = await runDryRunCoverageCycle(deps);
    assert.equal(report.projectedDiversity.distinctMarketsCount, 1);
    assert.equal(report.meetsDiversityTarget, false);
    assert.equal(report.remainingMarketsNeeded, 2);
  });

  it("executes scripts/dry-run.ts --dry-run --demo --json with zero keys and zero live spend", () => {
    const dir = makeTempDir();
    const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const scriptPath = path.resolve(process.cwd(), "scripts/dry-run.ts");

    const stdout = execFileSync(
      process.execPath,
      [tsxCli, scriptPath, "--dry-run", "--demo", "--json"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          DELPHI_SCOUT_MODE: "demo",
          DELPHI_API_ACCESS_KEY: "",
          DELPHI_WALLET_ADDRESS: "",
          DELPHI_EVIDENCE_LOG: path.join(dir, "evidence-log.jsonl"),
          DELPHI_FRICTION_LOG: path.join(dir, "api-friction.jsonl"),
          DELPHI_SDK_FINDINGS_LOG: path.join(dir, "sdk-findings.jsonl"),
        },
      },
    );

    const parsed = JSON.parse(stdout) as {
      dryRun: boolean;
      liveSubmissionsSent: number;
      meetsDiversityTarget: boolean;
      projectedDiversity: { distinctMarketsCount: number };
    };
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.liveSubmissionsSent, 0);
    assert.equal(parsed.meetsDiversityTarget, true);
    assert.ok(parsed.projectedDiversity.distinctMarketsCount >= 3);
    assert.ok(!stdout.includes("dlph_"));
  });

  it("fails closed when DELPHI_WALLET_ADDRESS and DORAHACKS_WALLET_ADDRESS mismatch", () => {
    const dir = makeTempDir();
    const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const scriptPath = path.resolve(process.cwd(), "scripts/dry-run.ts");

    assert.throws(() => {
      execFileSync(
        process.execPath,
        [tsxCli, scriptPath, "--dry-run", "--demo", "--json"],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          env: {
            ...process.env,
            DELPHI_SCOUT_MODE: "demo",
            DELPHI_API_ACCESS_KEY: "",
            DELPHI_WALLET_ADDRESS: "0x1111111111111111111111111111111111111111",
            DORAHACKS_WALLET_ADDRESS: "0x2222222222222222222222222222222222222222",
            DELPHI_EVIDENCE_LOG: path.join(dir, "evidence-log.jsonl"),
            DELPHI_FRICTION_LOG: path.join(dir, "api-friction.jsonl"),
            DELPHI_SDK_FINDINGS_LOG: path.join(dir, "sdk-findings.jsonl"),
          },
        },
      );
    });
  });
});
