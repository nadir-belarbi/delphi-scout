import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ApiFrictionEvent, FeedbackArea, ScoutMode } from "../types.js";

export interface TelemetrySummary {
  totalCalls: number;
  frictionEventsCount: number;
  errorCount: number;
  rateLimitHits: number;
  schemaDriftCount: number;
  warningCount: number;
  slowCallCount: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgLatencyMs: number;
  byEndpoint: Record<string, { calls: number; errors: number; avgLatencyMs: number }>;
  recentFriction: ApiFrictionEvent[];
}

const SLOW_THRESHOLD_MS = 1500;
const MAX_FRICTION_EVENTS = 5000;

export class FrictionLogger {
  private readonly logPath: string;
  private events: ApiFrictionEvent[] = [];

  constructor(logPath: string) {
    this.logPath = logPath;
    this.ensureDir();
    this.loadExisting();
  }

  private ensureDir(): void {
    const dir = path.dirname(this.logPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private loadExisting(): void {
    if (!existsSync(this.logPath)) return;
    try {
      const raw = readFileSync(this.logPath, "utf8");
      const lines = raw
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .slice(-MAX_FRICTION_EVENTS);
      this.events = lines
        .map((line) => {
          try {
            return JSON.parse(line) as ApiFrictionEvent;
          } catch {
            return null;
          }
        })
        .filter((e): e is ApiFrictionEvent => e !== null);
    } catch {
      this.events = [];
    }
  }

  record(input: {
    mode: ScoutMode;
    method: string;
    endpoint: string;
    status: number;
    latencyMs: number;
    requestId?: string;
    contractVersion?: string;
    errorCode?: string;
    errorMessage?: string;
    errorField?: string | null;
    rateLimitLimit?: number;
    rateLimitRemaining?: number;
    rateLimitReset?: number;
    warnings?: string;
    schemaEdgeCase?: string;
  }): ApiFrictionEvent {
    let category: ApiFrictionEvent["category"] = "ok";
    let suggestedFeedbackArea: FeedbackArea | undefined;

    if (input.status === 429 || (input.rateLimitRemaining !== undefined && input.rateLimitRemaining <= 2)) {
      category = "rate_limit";
      suggestedFeedbackArea = "api";
    } else if (input.status >= 400 || input.errorCode) {
      category = "error";
      suggestedFeedbackArea =
        input.errorCode === "unauthorized"
          ? "keys"
          : input.errorCode === "market_not_found"
            ? "markets"
            : "api";
    } else if (input.schemaEdgeCase) {
      category = "schema_drift";
      suggestedFeedbackArea = "api";
    } else if (input.warnings) {
      category = "warning";
      suggestedFeedbackArea = "docs";
    } else if (input.latencyMs >= SLOW_THRESHOLD_MS) {
      category = "latency";
      suggestedFeedbackArea = "api";
    }

    const event: ApiFrictionEvent = {
      at: new Date().toISOString(),
      ...input,
      category,
      suggestedFeedbackArea,
    };

    this.events.push(event);
    if (this.events.length > MAX_FRICTION_EVENTS) {
      this.events.splice(0, this.events.length - MAX_FRICTION_EVENTS);
    }
    try {
      this.ensureDir();
      appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      // Do not crash agent if disk log fails
    }
    return event;
  }

  getEvents(limit = 100): ApiFrictionEvent[] {
    return this.events.slice(-limit).reverse();
  }

  clear(): void {
    this.events = [];
    try {
      this.ensureDir();
      writeFileSync(this.logPath, "", "utf8");
    } catch {
      // ignore
    }
  }

  summarize(): TelemetrySummary {
    const latencies = this.events.map((e) => e.latencyMs).sort((a, b) => a - b);
    const totalCalls = this.events.length;
    const percentile = (p: number): number => {
      if (latencies.length === 0) return 0;
      const idx = Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length));
      return latencies[idx] ?? 0;
    };
    const avgLatencyMs =
      totalCalls === 0
        ? 0
        : Math.round(latencies.reduce((acc, v) => acc + v, 0) / totalCalls);

    const byEndpoint: Record<string, { calls: number; errors: number; totalLatency: number }> = {};
    let errorCount = 0;
    let rateLimitHits = 0;
    let schemaDriftCount = 0;
    let warningCount = 0;
    let slowCallCount = 0;

    for (const e of this.events) {
      const key = `${e.method} ${e.endpoint}`;
      const bucket = byEndpoint[key] ?? { calls: 0, errors: 0, totalLatency: 0 };
      bucket.calls += 1;
      bucket.totalLatency += e.latencyMs;
      if (e.category === "error" || e.status >= 400) {
        bucket.errors += 1;
        errorCount += 1;
      }
      if (e.category === "rate_limit") rateLimitHits += 1;
      if (e.category === "schema_drift") schemaDriftCount += 1;
      if (e.category === "warning") warningCount += 1;
      if (e.category === "latency") slowCallCount += 1;
      byEndpoint[key] = bucket;
    }

    const byEndpointFinal: TelemetrySummary["byEndpoint"] = {};
    for (const [k, v] of Object.entries(byEndpoint)) {
      byEndpointFinal[k] = {
        calls: v.calls,
        errors: v.errors,
        avgLatencyMs: v.calls > 0 ? Math.round(v.totalLatency / v.calls) : 0,
      };
    }

    const recentFriction = this.events
      .filter((e) => e.category !== "ok")
      .slice(-25)
      .reverse();

    return {
      totalCalls,
      frictionEventsCount: this.events.filter((e) => e.category !== "ok").length,
      errorCount,
      rateLimitHits,
      schemaDriftCount,
      warningCount,
      slowCallCount,
      p50LatencyMs: percentile(50),
      p95LatencyMs: percentile(95),
      avgLatencyMs,
      byEndpoint: byEndpointFinal,
      recentFriction,
    };
  }

  generateFeedbackDraft(): { title: string; area: FeedbackArea; text: string } {
    const summary = this.summarize();
    const requestIds = summary.recentFriction
      .map((e) => e.requestId)
      .filter((id): id is string => Boolean(id))
      .slice(0, 5);

    const lines: string[] = [
      "Automated DX telemetry summary from TriLingual Evidence Scout:",
      `- Total API calls observed: ${summary.totalCalls} (p50: ${summary.p50LatencyMs}ms, p95: ${summary.p95LatencyMs}ms)`,
      `- Friction events: ${summary.frictionEventsCount} (errors: ${summary.errorCount}, rate limits: ${summary.rateLimitHits}, schema drift: ${summary.schemaDriftCount}, warnings: ${summary.warningCount}, slow calls >=1500ms: ${summary.slowCallCount})`,
    ];

    if (requestIds.length > 0) {
      lines.push(`- Sample X-Request-Id values: ${requestIds.join(", ")}`);
    }

    lines.push(
      "",
      "Verified SDK v2.4.0 vs live OpenAPI 3.1.0 (https://delphi.fyi/v1/openapi.json, contract 1.0.0) discrepancies:",
      "1. GET /v1/limits (dist/client/evidence.d.ts:49-54): OpenAPI defines dailyCapLeft as string and dailyCapResetAt as string | null, plus required fields submitsPerHour, submissionsPerMarket, and standing. SDK v2.4.0 types dailyCapLeft: number, dailyCapResetAt: string, and omits standing/submitsPerHour/submissionsPerMarket.",
      "2. GET /v1/markets/{market}/entry-state (dist/client/evidence.d.ts:38-48): OpenAPI requires standing (tier, submissionsPerMarket, restrictedReasons, yield, reputation, strikes.{inWindow,windowSeconds,blockAt}), which SDK v2.4.0 omits completely.",
      "3. POST /v1/submissions/{id}/retry (dist/client/evidence.d.ts:156): SDK types return value as Promise<EvidenceResult<Submission>>, whereas OpenAPI 202 returns only { id, requestId } (additionalProperties: false) and 409 uses error code 'not_retryable' (missing from EvidenceErrorCode).",
      "4. EvidenceClient.submitEvidence (dist/client/evidence.js:49): Unconditionally runs form.append('note', p.note), risking 1 of 3 total item slots when note is empty; files JSDoc still says 'Up to 3 files' without noting the combined <=3 item cap.",
    );

    if (summary.recentFriction.length > 0) {
      lines.push("", "Recent live friction observations:");
      for (const item of summary.recentFriction.slice(0, 5)) {
        lines.push(
          `- [${item.category}] ${item.method} ${item.endpoint} -> HTTP ${item.status} (${item.latencyMs}ms)${item.errorCode ? ` code=${item.errorCode}` : ""}${item.schemaEdgeCase ? ` drift=${item.schemaEdgeCase}` : ""}${item.requestId ? ` reqId=${item.requestId}` : ""}`,
        );
      }
    }

    const text = lines.join("\n").slice(0, 3950);
    return {
      title: "SDK v2.4.0 / OpenAPI 3.1.0 type drift & Evidence API DX telemetry",
      area: "api",
      text,
    };
  }
}
