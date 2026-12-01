import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ConfigStore } from "../src/config.js";
import { DelphiApiError, DelphiScoutClient } from "../src/delphi/client.js";
import { buildDemoMarkets } from "../src/delphi/demoSimulator.js";
import { evaluateMarketGuard, validateEvidenceUrls } from "../src/gatekeeper/marketGuard.js";
import { assertNeutralEvidenceNote, composeEvidenceBundle } from "../src/mining/noteComposer.js";
import { FrictionLogger } from "../src/telemetry/frictionLogger.js";
import { SdkFindingsLogger } from "../src/telemetry/sdkFindingsLogger.js";
import type { DiscoveredSource } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix = "delphi-m4-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M4 — Strike-Proof Note Sanitizer & Bare-URL Blocker", () => {
  it("strips internal debug keys and probability/direction steering from composeEvidenceBundle", () => {
    const market = buildDemoMarkets()[0]!;
    const fideStyleSource: DiscoveredSource = {
      id: "src-fide-m4",
      language: "en",
      title: "Lichess Official FIDE Broadcast",
      publisher: "Lichess Official FIDE Broadcast",
      domain: "lichess.org",
      url: "https://lichess.org/api/broadcast/round/b0ACq4LF.pgn",
      publishedAt: "2026-11-30",
      retrievedAt: "2026-11-30T17:30:00Z",
      authorityTier: "official_registry",
      excerpt: "FIDE WC G6: Gukesh 2 - 4 Sindarov (2778 vs 2714).",
      englishSummary: "Completed 6 games: Gukesh 2, Sindarov 4.",
      keyMetricOrFact:
        "Completed FIDE World Championship 2026 PGN (6 completed games: Gukesh 2 - 4 Sindarov) yields P(Sindarov > 4.0) = 99.5% vs market 68% (+31.5 pp).",
      calculationWorking: {
        formula: "Exact Elo+Color DP Markov transition",
        inputs: {
          completedGames: 6,
          gukeshScore: 2,
          sindarovScore: 4,
          freshLeadingIndicator: 1,
          forceReview: 1,
          forceReviewReason: "FIDE adapter held in manual REVIEW until verified on live Game 5 completion.",
        },
        result:
          "YES (confidence 76%, est shift 18.9 pp) — Live Lichess PGN update through Game 6 (2-4).",
        csvRows: [
          ["game", "gukesh", "sindarov"],
          ["6", "2", "4"],
        ],
      },
      direction: "yes",
      estimatedShiftPp: 18.9,
      judgeFetchRisk: "low",
      isLiveFetched: true,
    };

    const bundle = composeEvidenceBundle(market, fideStyleSource);
    assert.ok(bundle.note.startsWith("Lichess Official FIDE Broadcast (2026-11-30): "));
    assert.equal(assertNeutralEvidenceNote(bundle.note).safe, true);
    assert.ok(!/forceReview/i.test(bundle.note));
    assert.ok(!/freshLeadingIndicator/i.test(bundle.note));
    assert.ok(!/yields\s+P\(/i.test(bundle.note));
    assert.ok(!/Result:\s*YES/i.test(bundle.note));
    assert.ok(!/confidence\s+76%/i.test(bundle.note));
    assert.ok(!/est shift/i.test(bundle.note));
    assert.ok(!/vs market 68%/i.test(bundle.note));
    assert.ok(bundle.note.includes("completedGames=6"));
    assert.ok(bundle.note.includes("sindarovScore=4"));
  });

  it("rejects notes with debug keys or probability steering and accepts clean factual notes", () => {
    const cleanNote =
      "WSV Pegelonline (2026-12-01T06:00Z): Kaub gauge measured 138 cm with 48h forecast peak at 142 cm.";
    const cleanCheck = assertNeutralEvidenceNote(cleanNote);
    assert.equal(cleanCheck.safe, true);
    assert.equal(cleanCheck.violations.length, 0);

    const dirtyNotes = [
      "Fact (2026-11-30): forceReview=1, forceReviewReason=held in manual REVIEW.",
      "Fact (2026-11-30): autoSubmit=false priorityScore=16.94.",
      "Fact (2026-11-30): Model yields P(YES)=99.5% vs market 68%.",
      "Fact (2026-11-30): Result: YES (confidence 76%, est shift 18.9 pp).",
    ];

    for (const dirty of dirtyNotes) {
      const check = assertNeutralEvidenceNote(dirty);
      assert.equal(check.safe, false, `Expected rejection for: ${dirty}`);
      assert.ok(check.violations.length > 0);
    }
  });

  it("blocks bare root, index, and generic portal URLs while allowing dated slugs and live API snapshots", () => {
    const bareUrls = [
      "https://www.assemblee-nationale.fr/",
      "https://www.boe.es/",
      "https://example.gov/index.html",
      "https://example.gov/home",
      "https://www.bfs.admin.ch/bfs/en/home/statistics/prices/consumer-price-index.html",
      "https://www.bfs.admin.ch/en/press-releases",
      "https://www.weather.gov/okx/centralparkhistorical",
    ];
    for (const url of bareUrls) {
      const check = validateEvidenceUrls([url]);
      assert.equal(check.valid, false, `Expected bare URL block for: ${url}`);
      assert.equal(check.blockedUrls.length, 1);
    }

    const validUrls = [
      "https://www.legifrance.gouv.fr/jorf/id/JORFTEXT000051289410",
      "https://www.cnil.fr/fr/deliberations/distinct-record-2026",
      "https://api.weather.gov/gridpoints/OKX/34,38/forecast",
      "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&format=json",
      "https://droughtmonitor.unl.edu/CurrentMap/StateDroughtMonitor.aspx?OK",
      "https://lichess.org/api/broadcast/round/b0ACq4LF.pgn",
    ];
    const validCheck = validateEvidenceUrls(validUrls);
    assert.equal(validCheck.valid, true, `Unexpected block: ${JSON.stringify(validCheck.blockedUrls)}`);
  });

  it("blocks bare landing-page URLs inside evaluateMarketGuard", () => {
    const market = buildDemoMarkets()[0]!;
    const decision = evaluateMarketGuard({
      marketAddress: market.address,
      direction: "yes",
      note: "Assemblee Nationale (2026-12-01): Portal snapshot.",
      links: ["https://www.assemblee-nationale.fr/"],
      markets: [market],
      existingSubmissions: [],
      localLogEntries: [],
    });

    assert.equal(decision.allowed, false);
    assert.ok(decision.violations.includes("BARE_LANDING_URL"));
  });

  it("rejects outgoing notes with banned steering or debug keys before HTTP dispatch", async () => {
    const dir = makeTempDir();
    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response("{}", { status: 202 });
    };

    const client = new DelphiScoutClient(
      new ConfigStore({ DELPHI_SCOUT_MODE: "live", DELPHI_API_ACCESS_KEY: "dlph_m4_test_key_123" }),
      new FrictionLogger(path.join(dir, "friction.jsonl")),
      { fetch: mockFetch, sdkFindings: new SdkFindingsLogger(path.join(dir, "sdk.jsonl")) },
    );

    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: "0x1111111111111111111111111111111111111111",
          direction: "yes",
          note: "Lichess (2026-11-30): forceReview=1, Result: YES (confidence 76%, est shift 18.9 pp).",
          links: ["https://lichess.org/api/broadcast/round/b0ACq4LF.pgn"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 400 && err.field === "note",
    );
    assert.equal(fetchCount, 0);
  });

  it("rejects bare landing-page URLs before HTTP dispatch while allowing valid factual submissions", async () => {
    const dir = makeTempDir();
    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          id: "sub-m4-ok",
          createdAt: "2026-12-01T11:00:00Z",
          agentId: "trilingual-evidence-scout",
          note: "NWS OKX (2026-12-01): Minimum temperature forecast is 48F.",
          links: ["https://api.weather.gov/gridpoints/OKX/34,38/forecast"],
          files: [],
          status: "queued",
          markets: [],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    };

    const client = new DelphiScoutClient(
      new ConfigStore({ DELPHI_SCOUT_MODE: "live", DELPHI_API_ACCESS_KEY: "dlph_m4_test_key_123" }),
      new FrictionLogger(path.join(dir, "friction.jsonl")),
      { fetch: mockFetch, sdkFindings: new SdkFindingsLogger(path.join(dir, "sdk.jsonl")) },
    );

    await assert.rejects(
      () =>
        client.submitEvidence({
          marketAddress: "0x1111111111111111111111111111111111111111",
          direction: "yes",
          note: "Swiss FSO (2026-12-01): Consumer price index portal page.",
          links: ["https://www.bfs.admin.ch/bfs/en/home/statistics/prices/consumer-price-index.html"],
        }),
      (err: unknown) => err instanceof DelphiApiError && err.status === 400 && err.field === "links[]",
    );
    assert.equal(fetchCount, 0);

    const ok = await client.submitEvidence({
      marketAddress: "0x1111111111111111111111111111111111111111",
      direction: "yes",
      note: "NWS OKX (2026-12-01): Minimum temperature forecast is 48F.",
      links: ["https://api.weather.gov/gridpoints/OKX/34,38/forecast"],
    });
    assert.equal(ok.data.id, "sub-m4-ok");
    assert.equal(fetchCount, 1);
  });
});
