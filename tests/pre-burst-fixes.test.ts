import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JOLPICA_F1_QUALIFYING_URL, openf1AbuDhabiAdapter } from "../src/adapters/openf1AbuDhabi.js";
import { DEFAULT_PRIMARY_ADAPTERS } from "../src/adapters/registry.js";
import { softwareReleasesAdapter } from "../src/adapters/softwareReleases.js";
import { AdapterStateStore, type AdapterFrictionEntry } from "../src/adapters/types.js";
import { CatalystClockAutopilot, computeBackoffDelayMs } from "../src/autopilot/catalystClock.js";
import { ConfigStore } from "../src/config.js";
import { DelphiScoutClient } from "../src/delphi/client.js";
import { runFastBurstShadowJudge } from "../src/gatekeeper/shadowJudge.js";
import { EvidenceMiningPipeline } from "../src/mining/pipeline.js";
import { EvidenceLogStore } from "../src/tracker/evidenceLog.js";
import type { CompetitionMarket } from "../src/types.js";

function makeTempStateStore(): AdapterStateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-preburst-"));
  return new AdapterStateStore(path.join(dir, "state.json"));
}

const ABU_DHABI_MARKET: CompetitionMarket = {
  address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  question: "Will Lando Norris finish ahead of George Russell in the 2026 Abu Dhabi GP per formula1.com?",
  category: "sports",
  status: "open",
  odds: { yes: 0.45, no: 0.55 },
  closeAt: "2026-12-06T16:00:00Z",
  evidenceCutoffAt: "2026-12-06T12:00:00Z",
  resolutionCriteria: "Resolves according to official Formula 1 Abu Dhabi GP standings.",
  dataSources: ["https://formula1.com"],
  judgmentPotUsdc: 25,
  settlementPotUsdc: 40,
  isCompetitionMarket: true,
};

const JOLPICA_2026_ABU_DHABI_PAYLOAD = {
  MRData: {
    RaceTable: {
      season: "2026",
      Races: [
        {
          season: "2026",
          round: "24",
          raceName: "Abu Dhabi Grand Prix",
          date: "2026-12-06",
          Circuit: { circuitId: "yas_marina", circuitName: "Yas Marina Circuit" },
          QualifyingResults: [
            {
              number: "4",
              position: "1",
              Driver: { driverId: "norris", permanentNumber: "4", code: "NOR", familyName: "Norris" },
            },
            {
              number: "63",
              position: "6",
              Driver: { driverId: "russell", permanentNumber: "63", code: "RUS", familyName: "Russell" },
            },
          ],
        },
      ],
    },
  },
};

describe("Pre-Burst Surgical Fixes (Dec 5 15:00 UTC)", () => {
  it("Fix 1: CatalystClockAutopilot defaults to 5s burst polling with Retry-After 429 backoff", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-clock-"));
    try {
      const config = new ConfigStore({
        DELPHI_SCOUT_MODE: "demo",
        DELPHI_EVIDENCE_LOG: path.join(dir, "ev.jsonl"),
        DELPHI_FRICTION_LOG: path.join(dir, "fr.jsonl"),
      });
      const client = new DelphiScoutClient(config);
      const evidenceLog = new EvidenceLogStore(path.join(dir, "ev.jsonl"));
      const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);
      const autopilot = new CatalystClockAutopilot(config, client, pipeline, {
        logPath: path.join(dir, "autopilot.jsonl"),
        heartbeatPath: path.join(dir, "heartbeat.json"),
        killSwitchPath: path.join(dir, "KILL_SWITCH"),
        failedSubmitsPath: path.join(dir, "failed.json"),
        deltaLogPath: path.join(dir, "delta.jsonl"),
      });

      const status = autopilot.getStatus(Date.parse("2026-12-05T15:02:00Z"));
      assert.equal(status.burstPollSeconds, 5);
      assert.equal(status.activeBurst?.id, "openf1-abudhabi-quali-dec05");

      const burstDelay = computeBackoffDelayMs({ baseMs: 5_000, consecutiveErrors: 0 });
      assert.ok(burstDelay >= 4_250 && burstDelay <= 5_750, `expected ~5000ms jittered, got ${burstDelay}`);

      const rateLimitedDelay = computeBackoffDelayMs({
        baseMs: 5_000,
        consecutiveErrors: 1,
        retryAfterSeconds: 20,
      });
      assert.ok(rateLimitedDelay >= 20_000, `expected >=20000ms on Retry-After: 20, got ${rateLimitedDelay}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Fix 2: runFastBurstShadowJudge uses single-model Groq fast-path at >= 5pp shift (never calls Gemini)", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  baseProbYes: 45,
                  withEvidenceProbYes: 51.2,
                  estimatedShiftPP: 6.2,
                  direction: "YES",
                  noveltyScore: 0.92,
                  duplicateRisk: "LOW",
                  failureMode: "NONE",
                  rationale: "Fresh official qualifying result with clear grid edge.",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-fastjudge-"));
    const result = await runFastBurstShadowJudge({
      market: ABU_DHABI_MARKET,
      note: "Official Qualifying result: Lando Norris P1 vs George Russell P6.",
      links: [JOLPICA_F1_QUALIFYING_URL],
      claimedDirection: "YES",
      minShiftPp: 5,
      config: {
        groqApiKey: "test-groq-key",
        geminiApiKey: "test-gemini-key",
        fetchFn: mockFetch,
        cachePath: path.join(dir, "cache.json"),
        deltaLogPath: path.join(dir, "delta.jsonl"),
      },
    });

    assert.equal(result.decision, "APPROVE");
    assert.equal(result.dualAiUnanimous, false);
    assert.equal(result.fastTrackApproved, true);
    assert.equal(result.estimatedShiftPp, 6.2);
    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0].includes("api.groq.com"));
  });

  it("Fix 3a: softwareReleasesAdapter returns [] when no open Go milestone exists (never emits openIssues=-1)", async () => {
    const goMarket: CompetitionMarket = {
      address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      question: "Will Go 1.27.5 be officially released on go.dev before December 15, 2026?",
      category: "tech",
      status: "open",
      odds: { yes: 0.4, no: 0.6 },
      closeAt: "2026-12-15T23:59:00Z",
      evidenceCutoffAt: "2026-12-15T22:00:00Z",
      resolutionCriteria: "Resolves YES if go1.27.5 appears on go.dev/dl/?mode=json.",
      dataSources: ["https://go.dev/dl/?mode=json"],
      judgmentPotUsdc: 25,
      settlementPotUsdc: 40,
      isCompetitionMarket: true,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("go.dev/dl")) {
        return new Response(JSON.stringify([{ version: "go1.27.4", stable: true }]), { status: 200 });
      }
      // GitHub milestones endpoint returns NO matching Go1.27.5 milestone
      return new Response(
        JSON.stringify([
          {
            title: "Go1.28",
            open_issues: 14,
            closed_issues: 2,
            updated_at: "2026-12-05T10:00:00Z",
            html_url: "https://github.com/golang/go/milestone/999",
          },
        ]),
        { status: 200 },
      );
    };

    const cards = await softwareReleasesAdapter.fetchEvidence(goMarket, {
      fetchFn: mockFetch,
      stateStore: makeTempStateStore(),
      logFriction: () => {},
      nowMs: Date.parse("2026-12-05T12:00:00Z"),
    });

    assert.deepEqual(cards, []);
  });

  it("Fix 3b: eurostat-ecb-cpi-base-effect is disabled in DEFAULT_PRIMARY_ADAPTERS", () => {
    const ids = DEFAULT_PRIMARY_ADAPTERS.map((a) => a.id);
    assert.equal(ids.includes("eurostat-ecb-cpi-base-effect"), false);
  });

  it("Fix 4a: openf1-abudhabi falls back to Jolpica-F1 on HTTP 401 from /sessions and logs exact status", async () => {
    const friction: AdapterFrictionEntry[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.openf1.org")) {
        return new Response("Unauthorized during live session", { status: 401 });
      }
      if (url === JOLPICA_F1_QUALIFYING_URL) {
        return new Response(JSON.stringify(JOLPICA_2026_ABU_DHABI_PAYLOAD), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const cards = await openf1AbuDhabiAdapter.fetchEvidence(ABU_DHABI_MARKET, {
      fetchFn: mockFetch,
      stateStore: makeTempStateStore(),
      logFriction: (entry) => friction.push(entry),
      nowMs: Date.parse("2026-12-05T15:05:00Z"),
    });

    assert.equal(cards.length, 1);
    assert.equal(cards[0].sourceUrl, JOLPICA_F1_QUALIFYING_URL);
    assert.equal(cards[0].domain, "api.jolpi.ca");
    assert.equal(cards[0].numericValue, 1);
    assert.equal(cards[0].thresholdValue, 6);
    assert.equal(cards[0].stats.jolpicaFallback, 1);
    assert.ok(friction.some((f) => f.status === 401 && f.endpoint.includes("api.openf1.org")));
    assert.ok(friction.some((f) => f.status === 200 && f.endpoint === JOLPICA_F1_QUALIFYING_URL));
  });

  it("Fix 4b: openf1-abudhabi falls back to Jolpica-F1 on HTTP 401 from /session_result", async () => {
    const friction: AdapterFrictionEntry[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/v1/sessions")) {
        return new Response(
          JSON.stringify([
            {
              session_key: 9991,
              session_name: "Qualifying",
              date_start: "2026-12-05T14:00:00Z",
              date_end: "2026-12-05T15:00:00Z",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/v1/session_result")) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url === JOLPICA_F1_QUALIFYING_URL) {
        return new Response(JSON.stringify(JOLPICA_2026_ABU_DHABI_PAYLOAD), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const cards = await openf1AbuDhabiAdapter.fetchEvidence(ABU_DHABI_MARKET, {
      fetchFn: mockFetch,
      stateStore: makeTempStateStore(),
      logFriction: (entry) => friction.push(entry),
      nowMs: Date.parse("2026-12-05T15:05:00Z"),
    });

    assert.equal(cards.length, 1);
    assert.equal(cards[0].sourceUrl, JOLPICA_F1_QUALIFYING_URL);
    assert.equal(cards[0].stats.jolpicaFallback, 1);
    assert.ok(friction.some((f) => f.status === 401 && f.endpoint.includes("/v1/session_result")));
  });

  it("Fix 4c: Jolpica-F1 fallback ignores stale 2025 season data", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.openf1.org")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          MRData: {
            RaceTable: {
              season: "2025",
              Races: [
                {
                  season: "2025",
                  round: "24",
                  raceName: "Abu Dhabi Grand Prix",
                  date: "2025-12-07",
                  Circuit: { circuitId: "yas_marina" },
                  QualifyingResults: [
                    { number: "4", position: "1", Driver: { driverId: "norris", code: "NOR" } },
                    { number: "63", position: "7", Driver: { driverId: "russell", code: "RUS" } },
                  ],
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    };

    const cards = await openf1AbuDhabiAdapter.fetchEvidence(ABU_DHABI_MARKET, {
      fetchFn: mockFetch,
      stateStore: makeTempStateStore(),
      logFriction: () => {},
      nowMs: Date.parse("2026-12-05T15:05:00Z"),
    });

    assert.deepEqual(cards, []);
  });
});
