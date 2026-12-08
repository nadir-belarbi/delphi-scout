import type { IncomingMessage, ServerResponse } from "node:http";
import type { CatalystClockAutopilot } from "../autopilot/catalystClock.js";
import type { ConfigStore } from "../config.js";
import { DelphiApiError, type DelphiScoutClient } from "../delphi/client.js";
import { evaluateInformationGain, OVERRIDABLE_LIVE_BLOCK_RE } from "../gatekeeper/informationGain.js";
import type { EvidenceMiningPipeline } from "../mining/pipeline.js";
import type { FrictionLogger } from "../telemetry/frictionLogger.js";
import type { EvidenceLogStore } from "../tracker/evidenceLog.js";
import type {
  AttachmentPayload,
  EvidenceDirection,
  FeedbackArea,
  ScoutMode,
  SupportedLanguage,
} from "../types.js";

export interface ApiContext {
  config: ConfigStore;
  client: DelphiScoutClient;
  pipeline: EvidenceMiningPipeline;
  autopilot: CatalystClockAutopilot;
  friction: FrictionLogger;
  evidenceLog: EvidenceLogStore;
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body too large (max 2 MB).");
    this.name = "PayloadTooLargeError";
  }
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      req.resume();
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

const LOCAL_HOST_HEADER_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function validateLocalHostAndOrigin(req: IncomingMessage): { ok: boolean; reason?: string } {
  const host = String(req.headers.host ?? "").trim();
  if (!LOCAL_HOST_HEADER_RE.test(host)) {
    return { ok: false, reason: "Forbidden Host header (localhost/127.0.0.1 only)." };
  }
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin === "string" && rawOrigin.trim().length > 0) {
    try {
      const originUrl = new URL(rawOrigin.trim());
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
        return { ok: false, reason: "Forbidden Origin protocol." };
      }
      if (!LOCAL_ORIGIN_HOSTS.has(originUrl.hostname.toLowerCase())) {
        return { ok: false, reason: "Forbidden cross-origin request." };
      }
    } catch {
      return { ok: false, reason: "Malformed Origin header." };
    }
  }
  return { ok: true };
}

export async function handleApiRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: ApiContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (!pathname.startsWith("/api/")) return false;

  const originCheck = validateLocalHostAndOrigin(req);
  if (!originCheck.ok) {
    sendJson(res, 403, { error: originCheck.reason ?? "Forbidden" });
    return true;
  }

  if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
    if (!contentType.startsWith("application/json")) {
      sendJson(res, 415, {
        error: "Mutating /api/* requests require Content-Type: application/json.",
      });
      return true;
    }
  }

  try {
    // GET /api/status — consolidated dashboard snapshot
    if (method === "GET" && pathname === "/api/status") {
      const configPublic = ctx.config.getPublic();
      let qualification = null;
      let limits = null;
      let terms = null;
      let authWarning: string | null = null;
      try {
        qualification = await ctx.pipeline.getQualificationProgress();
      } catch (e) {
        authWarning = e instanceof Error ? e.message : String(e);
      }
      try {
        limits = (await ctx.client.getLimits()).data;
      } catch (e) {
        if (!authWarning) authWarning = e instanceof Error ? e.message : String(e);
      }
      try {
        terms = (await ctx.client.getTerms()).data;
      } catch {
        // captured above
      }
      sendJson(res, 200, {
        config: configPublic,
        limits,
        terms,
        authWarning,
        qualification,
        telemetry: ctx.friction.summarize(),
        adapters: ctx.pipeline.adapterRegistry.listAdapters(),
        outcomes: ctx.pipeline.outcomeLoop.summarize(),
        scorecard: ctx.pipeline.adapterScorecard.summarize(),
        verdictMonitor: ctx.pipeline.verdictMonitor.summarize(),
        autopilot: ctx.autopilot.getStatus(),
        candidatesCount: ctx.pipeline.getCandidates().length,
      });
      return true;
    }

    // GET /api/autopilot — Catalyst-Clock Sniper Autopilot status & upcoming burst windows
    if (method === "GET" && pathname === "/api/autopilot") {
      sendJson(res, 200, { autopilot: ctx.autopilot.getStatus() });
      return true;
    }

    // POST /api/autopilot/start — Start Catalyst-Clock Sniper Autopilot daemon
    if (method === "POST" && pathname === "/api/autopilot/start") {
      const body = await readJsonBody(req);
      let intervalMinutes = 15;
      if (body.intervalMinutes !== undefined) {
        if (
          typeof body.intervalMinutes !== "number" ||
          !Number.isInteger(body.intervalMinutes) ||
          body.intervalMinutes < 5 ||
          body.intervalMinutes > 120
        ) {
          sendJson(res, 400, { error: "intervalMinutes must be an integer between 5 and 120." });
          return true;
        }
        intervalMinutes = body.intervalMinutes;
      }
      let maxSubmitPerCycle = 2;
      if (body.maxSubmitPerCycle !== undefined) {
        if (
          typeof body.maxSubmitPerCycle !== "number" ||
          !Number.isInteger(body.maxSubmitPerCycle) ||
          body.maxSubmitPerCycle < 1 ||
          body.maxSubmitPerCycle > 5
        ) {
          sendJson(res, 400, { error: "maxSubmitPerCycle must be an integer between 1 and 5." });
          return true;
        }
        maxSubmitPerCycle = body.maxSubmitPerCycle;
      }
      const status = ctx.autopilot.start({
        backgroundIntervalMinutes: intervalMinutes,
        maxSubmitPerCycle,
        runImmediately: body.runImmediately !== false,
      });
      sendJson(res, 200, { autopilot: status });
      return true;
    }

    // POST /api/autopilot/stop — Stop Catalyst-Clock Sniper Autopilot daemon
    if (method === "POST" && pathname === "/api/autopilot/stop") {
      const status = ctx.autopilot.stop();
      sendJson(res, 200, { autopilot: status });
      return true;
    }

    // GET /api/adapters — primary-source adapter registry + verdict feedback stats
    if (method === "GET" && pathname === "/api/adapters") {
      sendJson(res, 200, {
        adapters: ctx.pipeline.adapterRegistry.listAdapters(),
        outcomes: ctx.pipeline.outcomeLoop.summarize(),
      });
      return true;
    }

    // POST /api/config — update mode, API key (in-memory only), wallet, agent headers, thresholds
    if (method === "POST" && pathname === "/api/config") {
      const body = await readJsonBody(req);
      const cur = ctx.config.getPublic();
      const nextApprove =
        body.gatekeeperApproveThreshold !== undefined
          ? body.gatekeeperApproveThreshold
          : cur.gatekeeperApproveThreshold;
      const nextReview =
        body.gatekeeperReviewThreshold !== undefined
          ? body.gatekeeperReviewThreshold
          : cur.gatekeeperReviewThreshold;
      if (
        typeof nextApprove !== "number" ||
        !Number.isFinite(nextApprove) ||
        nextApprove < 0 ||
        nextApprove > 100 ||
        typeof nextReview !== "number" ||
        !Number.isFinite(nextReview) ||
        nextReview < 0 ||
        nextReview > 100 ||
        nextApprove <= nextReview
      ) {
        sendJson(res, 400, {
          error:
            "Gatekeeper thresholds must be finite numbers in [0, 100] with gatekeeperApproveThreshold > gatekeeperReviewThreshold.",
        });
        return true;
      }
      const updated = ctx.config.update({
        mode: body.mode as ScoutMode | undefined,
        apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
        walletAddress: typeof body.walletAddress === "string" ? body.walletAddress : undefined,
        agentId: typeof body.agentId === "string" ? body.agentId : undefined,
        agentHarness: typeof body.agentHarness === "string" ? body.agentHarness : undefined,
        agentModel: typeof body.agentModel === "string" ? body.agentModel : undefined,
        gatekeeperApproveThreshold:
          typeof body.gatekeeperApproveThreshold === "number"
            ? body.gatekeeperApproveThreshold
            : undefined,
        gatekeeperReviewThreshold:
          typeof body.gatekeeperReviewThreshold === "number"
            ? body.gatekeeperReviewThreshold
            : undefined,
        enableLiveWebFetch:
          typeof body.enableLiveWebFetch === "boolean" ? body.enableLiveWebFetch : undefined,
      });
      sendJson(res, 200, { config: updated });
      return true;
    }

    // GET /api/markets — open competition markets + concurrency-capped entry states (max 4 concurrent)
    if (method === "GET" && pathname === "/api/markets") {
      const list = await ctx.client.listMarkets();
      const entryStates: Record<string, unknown> = {};
      const targets = list.markets.slice(0, 20);
      let cursor = 0;
      let rateLimited = false;
      const workerCount = Math.min(4, targets.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < targets.length) {
            const idx = cursor;
            cursor += 1;
            const m = targets[idx]!;
            if (rateLimited) {
              entryStates[m.address.toLowerCase()] = null;
              continue;
            }
            try {
              entryStates[m.address.toLowerCase()] = (await ctx.client.getEntryState(m.address)).data;
            } catch (err) {
              entryStates[m.address.toLowerCase()] = null;
              if (err instanceof DelphiApiError && err.status === 429) {
                rateLimited = true;
              }
            }
          }
        }),
      );
      sendJson(res, 200, {
        ...list,
        entryStates,
      });
      return true;
    }

    // POST /api/scout — scout one market or sweep all competition markets
    if (method === "POST" && pathname === "/api/scout") {
      const body = await readJsonBody(req);
      const marketAddress = typeof body.marketAddress === "string" ? body.marketAddress.trim() : "";
      const autoSubmit = body.autoSubmit === true;
      const rawMaxPerMarket =
        typeof body.maxPerMarket === "number" && Number.isFinite(body.maxPerMarket)
          ? Math.round(body.maxPerMarket)
          : 2;
      const maxPerMarket = Math.max(1, Math.min(3, rawMaxPerMarket));

      if (autoSubmit && ctx.config.getInternal().mode === "live") {
        sendJson(res, 400, {
          error:
            "Auto-Run Sprint (autoSubmit) is blocked in live mode to protect account standing. Use Catalyst-Clock Autopilot or manual review.",
        });
        return true;
      }

      if (marketAddress) {
        const { markets } = await ctx.client.listMarkets();
        const found = markets.find((m) => m.address.toLowerCase() === marketAddress.toLowerCase());
        if (!found) {
          sendJson(res, 404, { error: `Market ${marketAddress} not found.` });
          return true;
        }
        const result = await ctx.pipeline.scoutMarket(found, {
          autoSubmit,
          maxAutoSubmitPerMarket: maxPerMarket,
        });
        const qualification = await ctx.pipeline.getQualificationProgress();
        sendJson(res, 200, { ...result, qualification });
        return true;
      }

      const sweep = await ctx.pipeline.runScoutSweep({ autoSubmit, maxPerMarket });
      sendJson(res, 200, {
        ...sweep,
        candidates: ctx.pipeline.getCandidates(),
      });
      return true;
    }

    // GET /api/candidates
    if (method === "GET" && pathname === "/api/candidates") {
      const market = url.searchParams.get("market") ?? undefined;
      sendJson(res, 200, { candidates: ctx.pipeline.getCandidates(market) });
      return true;
    }

    // POST /api/candidates/dismiss
    if (method === "POST" && pathname === "/api/candidates/dismiss") {
      const body = await readJsonBody(req);
      const id = String(body.candidateId ?? "");
      const updated = ctx.pipeline.dismissCandidate(id);
      if (!updated) {
        sendJson(res, 404, { error: "Candidate not found." });
        return true;
      }
      sendJson(res, 200, { candidate: updated });
      return true;
    }

    // POST /api/submit — submit either an approved candidateId OR a custom manual evidence bundle
    if (method === "POST" && pathname === "/api/submit") {
      const body = await readJsonBody(req);
      const candidateId = typeof body.candidateId === "string" ? body.candidateId.trim() : "";

      if (candidateId) {
        const submission = await ctx.pipeline.submitCandidate(candidateId, {
          note: typeof body.note === "string" ? body.note : undefined,
          links: Array.isArray(body.links) ? body.links.map(String) : undefined,
          forceOverride: body.forceOverride === true,
        });
        const qualification = await ctx.pipeline.getQualificationProgress();
        sendJson(res, 200, { submission, qualification });
        return true;
      }

      // Manual custom submission routed through Information-Gain Gatekeeper first
      const marketAddress = String(body.marketAddress ?? "").trim();
      const note = String(body.note ?? "").trim();
      const links = Array.isArray(body.links)
        ? body.links.map((l) => String(l).trim()).filter(Boolean)
        : [];
      const rawDirection = String(body.direction ?? "neutral").trim().toLowerCase();
      if (rawDirection !== "yes" && rawDirection !== "no" && rawDirection !== "neutral") {
        sendJson(res, 400, { error: 'Invalid direction. Expected "yes", "no", or "neutral".' });
        return true;
      }
      const direction: EvidenceDirection = rawDirection;
      const rawLanguage = String(body.language ?? "en").trim().toLowerCase();
      if (rawLanguage !== "en" && rawLanguage !== "ar" && rawLanguage !== "fr" && rawLanguage !== "es") {
        sendJson(res, 400, { error: 'Invalid language. Expected "en", "ar", "fr", or "es".' });
        return true;
      }
      const language: SupportedLanguage = rawLanguage;
      const attachmentText = typeof body.attachmentText === "string" ? body.attachmentText.trim() : "";
      const rawAttName =
        typeof body.attachmentName === "string" && body.attachmentName.trim()
          ? body.attachmentName.trim().replace(/[\\/]/g, "_")
          : "manual-proof.txt";
      const attachmentName = rawAttName.slice(0, 80) || "manual-proof.txt";
      const files: AttachmentPayload[] = attachmentText
        ? [
            {
              filename: attachmentName,
              contentType: attachmentName.endsWith(".csv") ? "text/csv" : "text/plain",
              content: attachmentText,
              sizeBytes: Buffer.byteLength(attachmentText, "utf8"),
            },
          ]
        : [];

      const { markets } = await ctx.client.listMarkets();
      const market = markets.find((m) => m.address.toLowerCase() === marketAddress.toLowerCase());
      if (!market) {
        sendJson(res, 404, { error: `Market ${marketAddress} not found.` });
        return true;
      }

      const cfg = ctx.config.getInternal();
      let entryState = null;
      let limits = null;
      let existingSubs: Awaited<ReturnType<typeof ctx.client.listSubmissions>>["data"]["items"] = [];
      try {
        entryState = (await ctx.client.getEntryState(market.address)).data;
      } catch (err) {
        if (cfg.mode === "live") {
          sendJson(res, 503, {
            error: `Fail-closed preflight: unable to verify live entry-state (${err instanceof Error ? err.message : String(err)}).`,
          });
          return true;
        }
      }
      try {
        limits = (await ctx.client.getLimits()).data;
      } catch (err) {
        if (cfg.mode === "live") {
          sendJson(res, 503, {
            error: `Fail-closed preflight: unable to verify live limits/standing (${err instanceof Error ? err.message : String(err)}).`,
          });
          return true;
        }
      }
      try {
        existingSubs = (await ctx.client.listSubmissions({ market: market.address })).data.items;
      } catch (err) {
        if (cfg.mode === "live") {
          sendJson(res, 503, {
            error: `Fail-closed preflight: unable to verify existing market submissions (${err instanceof Error ? err.message : String(err)}).`,
          });
          return true;
        }
        existingSubs = [];
      }
      const localEntries = ctx.evidenceLog.getForMarket(market.address, cfg.mode);

      let domain = "manual-source";
      try {
        if (links[0]) domain = new URL(links[0]).hostname.replace(/^www\./, "");
      } catch {
        // ignore
      }

      const rawManualPub = typeof body.publishedAt === "string" ? body.publishedAt.trim() : "";
      const manualPublishedAt =
        rawManualPub && Number.isFinite(Date.parse(rawManualPub)) ? rawManualPub : "";
      const isOfficialHost =
        domain.endsWith(".gov") ||
        domain.endsWith(".gob.es") ||
        domain.endsWith(".gouv.fr") ||
        domain.endsWith(".gov.ae") ||
        domain.endsWith(".gov.sa") ||
        domain.endsWith(".gov.pl") ||
        domain.endsWith(".gov.br") ||
        domain.endsWith(".europa.eu") ||
        domain.endsWith(".wsv.de") ||
        domain === "usdmdataservices.unl.edu" ||
        domain === "datatracker.ietf.org";

      const gate = evaluateInformationGain({
        market,
        source: {
          id: "manual",
          language,
          title: "Manual Evidence Submission",
          publisher: domain,
          domain,
          url: links[0] ?? "",
          publishedAt: manualPublishedAt,
          retrievedAt: new Date().toISOString(),
          authorityTier: isOfficialHost ? "official_registry" : "primary_filing",
          excerpt: note.slice(0, 240),
          englishSummary: note.slice(0, 240),
          keyMetricOrFact: note.slice(0, 180),
          direction,
          estimatedShiftPp: 0,
          judgeFetchRisk: "low",
          isLiveFetched: false,
        },
        note,
        links,
        attachments: files,
        entryState,
        limits,
        existingSubmissions: existingSubs,
        localLogEntries: localEntries,
        approveThreshold: cfg.gatekeeperApproveThreshold,
        reviewThreshold: cfg.gatekeeperReviewThreshold,
      });

      const nonOverridableBlocks =
        cfg.mode === "live"
          ? gate.hardBlocks.filter((b) => !OVERRIDABLE_LIVE_BLOCK_RE.test(b))
          : gate.hardBlocks.filter((b) =>
              /manipulation|prompt-injection|Strike Shield|BLOCKED|Prohibited source|PII|1\.\.3 total items/i.test(
                b,
              ),
            );
      if (nonOverridableBlocks.length > 0) {
        sendJson(res, 422, {
          error: `Safety-critical Gatekeeper block (cannot override): ${nonOverridableBlocks.join(" | ")}`,
          gatekeeper: gate,
        });
        return true;
      }

      if (gate.hardBlocks.length > 0 && body.forceOverride !== true) {
        sendJson(res, 422, {
          error: `Gatekeeper blocked submission: ${gate.hardBlocks.join(" | ")}`,
          gatekeeper: gate,
        });
        return true;
      }

      const { data: submission } = await ctx.client.submitEvidence({
        marketAddress: market.address,
        note,
        links,
        files,
        direction,
        language,
      });

      ctx.evidenceLog.append({
        kind: "submit",
        mode: cfg.mode,
        agentId: cfg.agentId,
        marketAddress: market.address,
        language,
        direction,
        note,
        links,
        files: files.map((f) => f.filename),
        id: submission.id,
        status: submission.status,
        verdict: submission.markets[0]?.verdict ?? null,
        bountyBaseUnits: submission.markets[0]?.bounty?.amount ?? null,
      });

      const qualification = await ctx.pipeline.getQualificationProgress();
      sendJson(res, 200, { submission, gatekeeper: gate, qualification });
      return true;
    }

    // GET /api/submissions
    if (method === "GET" && pathname === "/api/submissions") {
      const market = url.searchParams.get("market") ?? undefined;
      const list = await ctx.client.listSubmissions({ market, limit: 100 });
      sendJson(res, 200, list);
      return true;
    }

    // GET /api/terms & POST /api/terms/accept
    if (method === "GET" && pathname === "/api/terms") {
      sendJson(res, 200, await ctx.client.getTerms());
      return true;
    }
    if (method === "POST" && pathname === "/api/terms/accept") {
      const body = await readJsonBody(req);
      const version = String(body.termsVersion ?? "").trim();
      if (!version) {
        sendJson(res, 400, { error: "termsVersion is required." });
        return true;
      }
      sendJson(res, 200, await ctx.client.acceptTerms(version));
      return true;
    }

    // GET /api/telemetry & GET /api/feedback & POST /api/feedback
    if (method === "GET" && pathname === "/api/telemetry") {
      sendJson(res, 200, {
        summary: ctx.friction.summarize(),
        events: ctx.friction.getEvents(80),
        draft: ctx.friction.generateFeedbackDraft(),
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/feedback") {
      const entries = await ctx.client.listFeedback();
      sendJson(res, 200, { entries });
      return true;
    }

    if (method === "POST" && pathname === "/api/feedback") {
      const body = await readJsonBody(req);
      const cfg = ctx.config.getInternal();
      const wallet = String(body.wallet ?? cfg.walletAddress ?? "").trim();
      const rawArea = String(body.area ?? "api").trim().toLowerCase();
      const validAreas = new Set<FeedbackArea>([
        "api",
        "keys",
        "site",
        "markets",
        "judging",
        "rewards",
        "docs",
        "other",
      ]);
      if (!validAreas.has(rawArea as FeedbackArea)) {
        sendJson(res, 400, {
          error:
            'Invalid feedback area. Expected one of: "api", "keys", "site", "markets", "judging", "rewards", "docs", "other".',
        });
        return true;
      }
      const area = rawArea as FeedbackArea;
      const text = String(body.text ?? "").trim();
      const title = typeof body.title === "string" ? body.title.trim() : undefined;
      const marketId = typeof body.marketId === "string" ? body.marketId.trim() : undefined;
      const submissionId =
        typeof body.submissionId === "string" ? body.submissionId.trim() : undefined;

      if (!text || text.length > 4000) {
        sendJson(res, 400, { error: "Feedback text is required (1..4,000 characters)." });
        return true;
      }
      const effectiveWallet =
        wallet || (cfg.mode === "demo" ? "0x1111111111111111111111111111111111111111" : "");
      if (!/^0x[0-9a-fA-F]{40}$/.test(effectiveWallet)) {
        sendJson(res, 400, {
          error: "Valid 0x wallet address matching your Delphi API key is required.",
        });
        return true;
      }

      const saved = await ctx.client.submitFeedback({
        wallet: effectiveWallet,
        area,
        text,
        title,
        marketId,
        submissionId,
      });
      sendJson(res, 201, { entry: saved });
      return true;
    }

    // POST /api/demo/reset — resets Safe Dry-Run simulator state cleanly (409 in live mode)
    if (method === "POST" && pathname === "/api/demo/reset") {
      if (ctx.config.getInternal().mode === "live") {
        sendJson(res, 409, {
          error: "Cannot reset Demo Simulator while operating in LIVE Mainnet mode.",
        });
        return true;
      }
      const body = await readJsonBody(req);
      const seed = body.seed !== false;
      ctx.client.simulator.reset(seed);
      ctx.pipeline.clearCandidates();
      ctx.evidenceLog.clearMode("demo");
      const qualification = await ctx.pipeline.getQualificationProgress();
      sendJson(res, 200, { ok: true, qualification });
      return true;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
    return true;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message });
      return true;
    }
    if (err instanceof DelphiApiError) {
      sendJson(res, err.status >= 400 && err.status < 600 ? err.status : 500, {
        error: err.message,
        code: err.code,
        field: err.field,
        retryable: err.retryable,
        retryAfterSeconds: err.retryAfterSeconds,
        limit: err.limit,
        terms: err.terms,
        requestId: err.requestId,
      });
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof SyntaxError ||
      /^(Request body|Invalid |Cannot |Wallet address|Blocked by|Safety-critical|Already submitted|Candidate .+ not found|Market .+ not found)/i.test(
        msg,
      )
    ) {
      sendJson(res, 400, { error: msg });
      return true;
    }
    ctx.friction.record({
      mode: ctx.config.getInternal().mode,
      method,
      endpoint: pathname,
      status: 500,
      latencyMs: 0,
      errorCode: "internal_error",
      errorMessage: msg.slice(0, 200),
    });
    sendJson(res, 500, { error: "Internal server error" });
    return true;
  }
}
