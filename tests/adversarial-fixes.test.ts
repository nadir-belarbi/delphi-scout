import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isAutopilotEligibleCandidate, scoreEvNatsCandidate } from "../src/autopilot/ranker.js";
import { resetShadowJudgeRuntimeState, runFastBurstShadowJudge } from "../src/gatekeeper/shadowJudge.js";
import type { CompetitionMarket, EvidenceCandidate } from "../src/types.js";

const FROZEN_NOW = Date.parse("2026-12-08T12:00:00Z");

function makeTestMarket(overrides?: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
    question: "Will EIA weekly gas storage report show Lower 48 net withdrawal >=50 Bcf?",
    category: "macro",
    status: "open",
    odds: { yes: 0.35, no: 0.65 },
    closeAt: new Date(FROZEN_NOW + 48 * 3600_000).toISOString(),
    evidenceCutoffAt: new Date(FROZEN_NOW + 36 * 3600_000).toISOString(),
    resolutionCriteria: "Resolves YES if official EIA storage report shows >= 50 Bcf withdrawal.",
    dataSources: ["https://ir.eia.gov/ngs/ngs.html"],
    judgmentPotUsdc: 25,
    settlementPotUsdc: 40,
    isCompetitionMarket: true,
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<EvidenceCandidate>): EvidenceCandidate {
  return {
    id: "cand-test-1",
    marketAddress: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
    marketQuestion: "Will EIA weekly gas storage report show Lower 48 net withdrawal >=50 Bcf?",
    language: "en",
    direction: "yes",
    adapterId: "eia-natgas-storage",
    auditorDecision: "REVIEW",
    auditorReasons: [],
    resolutionAudit: {
      passed: true,
      sourceAuthority: "eia.gov",
      metric: "net_withdrawal_bcf",
      targetDate: "2026-12-10",
      timezone: "America/New_York",
      roundingRule: "integer",
      ambiguousFields: [],
      traps: [],
    },
    staleSource: {
      passed: true,
      decision: "PASS",
      sourceDate: new Date(FROZEN_NOW - 5 * 60_000).toISOString(),
      ageHours: 0.1,
      zeroDeltaBlocked: false,
      priorYearBlocked: false,
      reasons: [],
    },
    crowding: {
      decision: "PASS",
      selfCrowdScore: 0,
      externalCrowdRisk: 10,
      selfSubmissions6h: 0,
      uniqueSelfDomains: 0,
      sameUrlWithin12h: false,
      potDepleted: false,
      reasons: [],
    },
    oddsVelocity: {
      deltaProb60mPp: 0,
      deltaProb6hPp: 0,
      has60mHistory: true,
      potDrop6hUsdc: 0,
      pricedInTriggered: false,
      residualGapPp: 12,
      decision: "PASS",
      reason: "Fresh unpriced signal.",
    },
    derivedDeltaPp: 14,
    source: {
      id: "src-eia-1",
      language: "en",
      title: "EIA Weekly Storage Report",
      publisher: "U.S. EIA",
      domain: "ir.eia.gov",
      url: "https://ir.eia.gov/ngs/ngs.html?date=2026-12-08",
      publishedAt: new Date(FROZEN_NOW - 5 * 60_000).toISOString(),
      retrievedAt: new Date(FROZEN_NOW).toISOString(),
      authorityTier: "official_registry",
      excerpt: "Working gas net decrease of 68 Bcf.",
      englishSummary: "Working gas net decrease of 68 Bcf.",
      keyMetricOrFact: "EIA reports 68 Bcf net withdrawal.",
      direction: "yes",
      estimatedShiftPp: 14,
      judgeFetchRisk: "low",
      isLiveFetched: true,
    },
    composedNote: "EIA (2026-12-08): Working gas net decrease of 68 Bcf.",
    links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
    attachments: [],
    gatekeeper: {
      verdict: "APPROVE",
      totalScore: 88,
      checks: [],
      hardBlocks: [],
      warnings: [],
      bundleItemCount: 2,
      estimatedConfidenceDeltaPp: 14,
      expectedValueUsdc: 12,
    },
    status: "discovered",
    createdAt: new Date(FROZEN_NOW).toISOString(),
    ...overrides,
  };
}

describe("FIX H1 — No-LLM-Key Fail-Closed & Fast-Burst Single-Model Separation", () => {
  it("H1a: runFastBurstShadowJudge with no LLM keys returns SKIPPED_NO_LLM fail-closed and candidate is ineligible in live mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h1a-"));
    try {
      const market = makeTestMarket();
      const shadow = await runFastBurstShadowJudge({
        market,
        note: "EIA reports 68 Bcf net withdrawal.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        claimedDirection: "YES",
        nowMs: FROZEN_NOW,
        config: {
          groqApiKey: "",
          geminiApiKey: "",
          cachePath: path.join(dir, "cache.json"),
          deltaLogPath: path.join(dir, "delta.jsonl"),
        },
      });

      assert.equal(shadow.configured, false);
      assert.equal(shadow.decision, "SKIPPED_NO_LLM");
      assert.equal(shadow.estimatedShiftPp, 0);
      assert.equal(shadow.noveltyScore, 0);
      assert.equal(shadow.duplicateRisk, "MEDIUM");
      assert.equal(shadow.dualAiUnanimous, false);

      // Even if someone passes an unconfigured shadow APPROVE, ranker MUST reject in live mode
      const cand = makeCandidate({
        shadowJudge: {
          configured: false,
          decision: "APPROVE",
          estimatedShiftPp: 10,
          noveltyScore: 0.9,
          rationale: "unconfigured",
          dualAiUnanimous: false,
        },
      });
      const ev = scoreEvNatsCandidate({
        candidate: cand,
        market,
        priorSubmissionsOnMarket: 0,
        isCatalystBurst: true,
        nowMs: FROZEN_NOW,
      });
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H1b: single-model Groq approval sets fastTrackApproved=true, dualAiUnanimous=false, and is eligible when configured in burst", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-h1b-"));
    resetShadowJudgeRuntimeState();
    try {
      const market = makeTestMarket();
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    baseProbYes: 35,
                    withEvidenceProbYes: 52,
                    estimatedShiftPP: 17,
                    direction: "YES",
                    noveltyScore: 0.92,
                    duplicateRisk: "LOW",
                    failureMode: "NONE",
                    rationale: "Official EIA release.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const shadow = await runFastBurstShadowJudge({
        market,
        note: "EIA reports 68 Bcf net withdrawal.",
        links: ["https://ir.eia.gov/ngs/ngs.html?date=2026-12-08"],
        claimedDirection: "YES",
        nowMs: FROZEN_NOW,
        config: {
          groqApiKey: "gsk_test_only_1234567890",
          geminiApiKey: "",
          fetchFn: mockFetch,
          cachePath: path.join(dir, "cache.json"),
          deltaLogPath: path.join(dir, "delta.jsonl"),
        },
      });

      assert.equal(shadow.configured, true);
      assert.equal(shadow.decision, "APPROVE");
      assert.equal(shadow.dualAiUnanimous, false);
      assert.equal(shadow.fastTrackApproved, true);

      const cand = makeCandidate({ shadowJudge: shadow });
      const ev = scoreEvNatsCandidate({
        candidate: cand,
        market,
        priorSubmissionsOnMarket: 0,
        isCatalystBurst: true,
        nowMs: FROZEN_NOW,
      });
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live", undefined, true), true);
      assert.equal(isAutopilotEligibleCandidate(cand, ev, "live", undefined, false), false);
    } finally {
      resetShadowJudgeRuntimeState();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
