import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ConfigStore } from "../src/config.js";
import { startControlDeckServer, type ControlDeckServer } from "../src/server/index.js";

const tmpDirs: string[] = [];
let activeServer: ControlDeckServer | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Control Deck HTTP Server Integration", () => {
  it("serves dark-mode UI HTML and all Control Deck API routes cleanly", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "delphi-server-test-"));
    tmpDirs.push(dir);

    const config = new ConfigStore({
      DELPHI_SCOUT_MODE: "demo",
      DELPHI_EVIDENCE_LOG: path.join(dir, "evidence-log.jsonl"),
      DELPHI_FRICTION_LOG: path.join(dir, "api-friction.jsonl"),
    });

    activeServer = await startControlDeckServer({ port: 0, host: "127.0.0.1", config });

    // 1. Static dark-mode UI check
    const htmlRes = await fetch(`${activeServer.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('<meta name="color-scheme" content="dark">'));
    assert.ok(html.includes("TriLingual Evidence Scout"));

    // 2. Status & Markets
    const statusRes = await fetch(`${activeServer.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      config: { mode: string };
      qualification: { judgedNonManipulationCount: number };
    };
    assert.equal(statusJson.config.mode, "demo");
    assert.equal(statusJson.qualification.judgedNonManipulationCount, 2);

    const mktsRes = await fetch(`${activeServer.url}/api/markets`);
    assert.equal(mktsRes.status, 200);
    const mktsJson = (await mktsRes.json()) as { markets: Array<{ address: string }> };
    assert.equal(mktsJson.markets.length, 6);

    // 3. Scout & auto-submit qualification sprint via REST API
    const scoutRes = await fetch(`${activeServer.url}/api/scout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoSubmit: true, maxPerMarket: 2 }),
    });
    assert.equal(scoutRes.status, 200);
    const scoutJson = (await scoutRes.json()) as {
      qualification: { isQualified: boolean; judgedNonManipulationCount: number };
    };
    assert.equal(scoutJson.qualification.isQualified, true);
    assert.ok(scoutJson.qualification.judgedNonManipulationCount >= 10);

    // 4. Telemetry & Feedback Bounty submission
    const telRes = await fetch(`${activeServer.url}/api/telemetry`);
    assert.equal(telRes.status, 200);
    const telJson = (await telRes.json()) as {
      summary: { totalCalls: number };
      draft: { title: string; text: string };
    };
    assert.ok(telJson.summary.totalCalls > 0);
    assert.ok(telJson.draft.text.includes("dailyCapLeft"));

    const fbRes = await fetch(`${activeServer.url}/api/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        area: "api",
        title: telJson.draft.title,
        text: telJson.draft.text,
      }),
    });
    assert.equal(fbRes.status, 201);
  });
});
