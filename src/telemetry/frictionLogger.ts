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
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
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
      "Verified SDK v2.4.0 vs OpenAPI 3.1.0 discrepancies encountered during integration:",
      "1. GET /v1/limits schema mismatch: OpenAPI 3.1.0 defines `dailyCapLeft` as string (USDC.e base units) and `dailyCapResetAt` as string | null, whereas @gensyn-ai/gensyn-delphi-sdk@2.4.0 EvidenceLimits types them as `number` and non-nullable `string`.",
      "2. EvidenceClient.submitEvidence unconditionally executes `form.append('note', p.note)`. If an agent submits only links/files with empty note, sending an empty note field risks consuming 1 of the 3 total item slots.",
      "3. SubmitEvidenceParams.files JSDoc states 'Up to 3 files' without warning that the 2026-11-23 rule limits total items (note + links[] + files) to 3.",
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
