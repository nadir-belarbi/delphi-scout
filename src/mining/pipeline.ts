import { createHash } from "node:crypto";
import path from "node:path";
import { PrimaryAdapterRegistry } from "../adapters/registry.js";
import { evidenceCardToDiscoveredSource, type EvidenceCard } from "../adapters/types.js";
import {
  DUAL_AI_BURST_FAST_TRACK_ADAPTERS,
  isAutopilotEligibleCandidate,
  scoreEvNatsCandidate,
} from "../autopilot/ranker.js";
import { baseUnitsToUsdc } from "../util/money.js";
import type { ConfigStore } from "../config.js";
import { DelphiApiError, type DelphiScoutClient } from "../delphi/client.js";
import { evaluateCrowdingGate } from "../gatekeeper/crowdingGate.js";
import { auditEvidenceCard } from "../gatekeeper/deltaAuditor.js";
import { evaluateInformationGain, OVERRIDABLE_LIVE_BLOCK_RE } from "../gatekeeper/informationGain.js";
import { OddsHistoryStore } from "../gatekeeper/oddsVelocity.js";
import { auditMarketResolutionSpec } from "../gatekeeper/resolutionAudit.js";
import { runFastBurstShadowJudge, runShadowJudge } from "../gatekeeper/shadowJudge.js";
import { evaluateStaleSourceGuard } from "../gatekeeper/staleSource.js";
import { buildCatalystSchedule, computeHourlyRateBudget, type CatalystWindow } from "../scheduler/catalystScheduler.js";
import { AdapterScorecard } from "../tracker/adapterScorecard.js";
import type { EvidenceLogStore } from "../tracker/evidenceLog.js";
import {
  normalizeVerdict,
  OutcomeFeedbackLoop,
  shouldPauseAutoSubmitForStanding,
} from "../tracker/outcomeLoop.js";
import { computeQualificationProgress } from "../tracker/qualification.js";
import { VerdictMonitor } from "../tracker/verdictMonitor.js";
import type {
  CompetitionMarket,
  EntryState,
  EvidenceCandidate,
  QualificationProgress,
  Submission,
} from "../types.js";
import { composeEvidenceBundle } from "./noteComposer.js";
import { buildMultilingualQueryPlan } from "./queryPlanner.js";
import { discoverMultilingualSources } from "./sourceFetcher.js";

export function computePayloadContentHash(
  note: string,
  links: string[],
  attachments: Array<{ filename: string; content: string | Uint8Array }> = [],
): string {
  const normalizedLinks = [...links].map((l) => l.trim()).sort().join(",");
  const normalizedFiles = attachments
    .map((a) => {
      const body =
        typeof a.content === "string"
          ? a.content
          : Buffer.from(a.content).toString("base64");
      return `${a.filename}:${body}`;
    })
    .sort()
    .join("|");
  return createHash("sha256")
    .update(`${note.trim()}\n${normalizedLinks}\n${normalizedFiles}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Deterministic UUID-formatted Idempotency-Key derived from (marketAddress, payloadContentHash)
 * so retries after 5xx/timeout ALWAYS reuse the exact same key and never double-submit.
 */
export function computeDeterministicIdempotencyKey(
  marketAddress: string,
  payloadContentHash: string,
): string {
  const hex = createHash("sha256")
    .update(`${marketAddress.toLowerCase()}:${payloadContentHash}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface DryRunRow {
  marketAddress: string;
  question: string;
  yesPct: number;
  adapterId: string;
  direction: string;
  confidence: number;
  estimatedShiftPp: number;
  auditDecision: string;
  gatekeeperVerdict: string;
  gatekeeperScore: number;
  wouldSubmit: boolean;
  reason: string;
  bundleItems: number;
  hasCsv: boolean;
}

export interface ScoutMarketResult {
  market: CompetitionMarket;
  entryState: EntryState | null;
  queries: ReturnType<typeof buildMultilingualQueryPlan>;
  candidates: EvidenceCandidate[];
  autoSubmitted: Submission[];
  matchedAdapterIds?: string[];
  primarySourceStatus?: "ADAPTER_MATCHED" | "NO_PRIMARY_SOURCE";
}

export class EvidenceMiningPipeline {
  private candidates = new Map<string, EvidenceCandidate>();
  public readonly adapterRegistry: PrimaryAdapterRegistry;
  public readonly outcomeLoop: OutcomeFeedbackLoop;
  public readonly oddsHistory: OddsHistoryStore;
  public readonly adapterScorecard: AdapterScorecard;
  public readonly verdictMonitor: VerdictMonitor;
  private readonly logDir: string;

  constructor(
    private readonly config: ConfigStore,
    private readonly client: DelphiScoutClient,
    public readonly evidenceLog: EvidenceLogStore,
    options?: {
      adapterRegistry?: PrimaryAdapterRegistry;
      outcomeLoop?: OutcomeFeedbackLoop;
      oddsHistory?: OddsHistoryStore;
      adapterScorecard?: AdapterScorecard;
      verdictMonitor?: VerdictMonitor;
    },
  ) {
    this.logDir = path.dirname(this.config.getInternal().evidenceLogPath);
    this.adapterRegistry =
      options?.adapterRegistry ??
      new PrimaryAdapterRegistry({
        statePath: path.join(this.logDir, "adapter-state.json"),
        frictionPath: path.join(this.logDir, "adapter-friction.jsonl"),
      });
    this.outcomeLoop =
      options?.outcomeLoop ??
      new OutcomeFeedbackLoop(
        path.join(this.logDir, "verdicts.jsonl"),
        path.join(this.logDir, "quarantined-domains.json"),
      );
    this.oddsHistory =
      options?.oddsHistory ?? new OddsHistoryStore(path.join(this.logDir, "odds-history.jsonl"));
    this.adapterScorecard =
      options?.adapterScorecard ??
      new AdapterScorecard(path.join(this.logDir, "adapter-scorecard.json"));
    this.verdictMonitor =
      options?.verdictMonitor ??
      new VerdictMonitor(path.join(this.logDir, "verdict-monitor.json"));
  }

  /** Test seam to register an explicitly constructed candidate without relying on demo adapters. */
  seedCandidateForTest(candidate: EvidenceCandidate): void {
    this.candidates.set(candidate.id, candidate);
  }

  async syncRecentVerdicts(): Promise<void> {
    const cfg = this.config.getInternal();
    try {
      const recentSubs = (await this.client.listSubmissions({ limit: 50 })).data.items;
      for (const sub of recentSubs) {
        if (sub.status !== "judged") continue;
        const adapterId = this.inferAdapterIdFromSubmission(sub);
        const linkDomain = (() => {
          try {
            return new URL((sub.links ?? [])[0] ?? "").hostname.toLowerCase();
          } catch {
            return "unknown";
          }
        })();
        for (const mkt of sub.markets) {
          if (!mkt?.marketAddress || !mkt.verdict) continue;
          const normVerdict = mkt.verdict.trim().toLowerCase().replace(/\s+/g, "_");
          const judgmentUsdc = Number(mkt.bounty?.amount ?? 0) / 1e6;
          const settlementUpToUsd = Number(mkt.settlementUpTo ?? 0) / 1e6;
          this.outcomeLoop.recordOutcome({
            at: sub.createdAt,
            submissionId: sub.id,
            marketId: mkt.marketAddress,
            archetype: adapterId,
            adapterId,
            sourceDomain: linkDomain,
            isPrimaryAdapter: adapterId !== "web-discovery",
            noteTemplateId: "structured-4part",
            verdict: normalizeVerdict(mkt.verdict),
            reason: mkt.reason ?? "",
            rewardUsdc: judgmentUsdc,
            strikes: normVerdict === "manipulation" ? 1 : 0,
          });
          this.adapterScorecard.record({
            at: sub.createdAt,
            submissionId: sub.id,
            marketAddress: mkt.marketAddress,
            adapterId,
            verdict: normVerdict,
            judgmentUsdc,
            settlementUpToUsd,
            claimedShiftPp: 0,
          });
          this.verdictMonitor.record({
            at: sub.createdAt,
            submissionId: sub.id,
            marketAddress: mkt.marketAddress,
            marketFamily: adapterId === "web-discovery" ? "news" : adapterId.split("-")[0] ?? "general",
            adapterId,
            noteTemplateId: "structured-4part",
            verdict: normVerdict,
            judgmentUsdc,
            settlementUpToUsd,
          });
        }
      }
    } catch {
      // resilient in offline/demo cases
      void cfg;
    }
  }

  private inferAdapterIdFromSubmission(sub: Submission): string {
    const link = (sub.links ?? [])[0] ?? "";
    let host = "";
    try {
      host = new URL(link.trim()).hostname.toLowerCase();
    } catch {
      return "web-discovery";
    }
    const hostMatches = (domain: string): boolean => host === domain || host.endsWith(`.${domain}`);
    if (hostMatches("ensemble-api.open-meteo.com")) return "open-meteo-ensemble";
    if (hostMatches("api.weather.gov")) return "nws-central-park-nyc";
    if (hostMatches("pegelonline.wsv.de")) return "pegelonline-rhine-kaub";
    if (hostMatches("olinda.bcb.gov.br")) return "bcb-focus-ipca";
    if (hostMatches("api.sejm.gov.pl")) return "sejm-budget-2027";
    if (hostMatches("ir.eia.gov")) return "eia-natgas-storage";
    if (hostMatches("usdmdataservices.unl.edu")) return "usdm-state-drought";
    if (hostMatches("datatracker.ietf.org")) return "ietf-datatracker";
    if (hostMatches("nodejs.org") || hostMatches("go.dev") || hostMatches("github.com")) {
      return "software-releases";
    }
    if (hostMatches("wikipedia.org") || hostMatches("wikimedia.org")) return "wikipedia-siteinfo-articles";
    if (hostMatches("ecb.europa.eu") || hostMatches("ec.europa.eu") || hostMatches("destatis.de")) {
      return "eurostat-ecb-cpi-base-effect";
    }
    if (hostMatches("api.openf1.org") || hostMatches("api.jolpi.ca")) return "openf1-abudhabi";
    if (hostMatches("lichess.org") || hostMatches("fide.com")) return "fide-wc-live";
    return "web-discovery";
  }

  getCandidates(marketAddress?: string): EvidenceCandidate[] {
    const all = Array.from(this.candidates.values());
    const filtered = marketAddress
      ? all.filter((c) => c.marketAddress.toLowerCase() === marketAddress.toLowerCase())
      : all;
    return filtered.sort((a, b) => b.gatekeeper.totalScore - a.gatekeeper.totalScore);
  }

  getCandidate(id: string): EvidenceCandidate | undefined {
    return this.candidates.get(id);
  }

  clearCandidates(): void {
    this.candidates.clear();
  }

  dismissCandidate(id: string): EvidenceCandidate | null {
    const c = this.candidates.get(id);
    if (!c) return null;
    c.status = "dismissed";
    return c;
  }

  async scoutMarket(
    market: CompetitionMarket,
    opts?: { autoSubmit?: boolean; maxAutoSubmitPerMarket?: number; isCatalystBurst?: boolean },
  ): Promise<ScoutMarketResult> {
    const cfg = this.config.getInternal();

    // 1. Entry-state & account limits preflight (per OpenAPI 3.1.0 & reference/evidence-api.md)
    let entryState: EntryState | null = null;
    try {
      entryState = (await this.client.getEntryState(market.address)).data;
    } catch {
      entryState = null;
    }

    let limits = null;
    try {
      limits = (await this.client.getLimits()).data;
    } catch {
      limits = null;
    }

    // 2. Fetch existing submissions on this market + local evidence-log to prevent duplicates
    let existingSubmissions: Submission[] = [];
    try {
      existingSubmissions = (
        await this.client.listSubmissions({ market: market.address, limit: 50 })
      ).data.items;
    } catch {
      existingSubmissions = [];
    }
    const seededDemoLogs =
      cfg.mode === "demo"
        ? this.client.simulator
            .getSeededLogEntries()
            .filter((e) => e.marketAddress.toLowerCase() === market.address.toLowerCase())
        : [];
    const localEntries = [...seededDemoLogs, ...this.evidenceLog.getForMarket(market.address, cfg.mode)];

    // 3. Plan multilingual EN/AR/FR/ES queries & run Primary-Source Adapter Registry FIRST
    const queries = buildMultilingualQueryPlan(market);
    const demotedSet = new Set<string>([
      ...this.outcomeLoop.summarize().demotedAdapters,
      ...this.adapterScorecard.getCoolingOrDemotedAdapterIds(),
    ]);
    this.oddsHistory.recordMarkets([market]);
    const adapterRun =
      cfg.mode === "live"
        ? await this.adapterRegistry.runForMarket(market, {
            disabledAdapterIds: demotedSet,
            skipConditionalEtag: existingSubmissions.length === 0,
          })
        : { matchedAdapterIds: [] as string[], cards: [] as EvidenceCard[] };

    const discovered: EvidenceCandidate[] = [];
    const priorRationales = this.outcomeLoop.getPriorRationalesForMarket(market.address, 5);
    const resolutionSpec = auditMarketResolutionSpec(market);

    // 3A. Evaluate typed Primary-Source EvidenceCards via Resolution Audit -> Stale-Source -> Delta Auditor -> Crowding Gate -> Odds Velocity -> 8-Guard Gatekeeper -> Shadow Judge
    for (const card of adapterRun.cards) {
      const source = evidenceCardToDiscoveredSource(card);
      const bundle = composeEvidenceBundle(market, source);
      const audit = auditEvidenceCard({
        card,
        market,
        existingSubmissions,
      });
      const effectivePubIso =
        typeof card.stats?.publishedIso === "string"
          ? card.stats.publishedIso
          : card.asOfDate === card.retrievedAt.slice(0, 10)
            ? card.retrievedAt
            : card.asOfDate;

      const staleSource = evaluateStaleSourceGuard({
        sourceDate: effectivePubIso,
        numericValue: card.numericValue,
        priorValue: card.priorValue,
        hasFreshLeadingIndicator: Boolean(card.stats?.freshLeadingIndicator),
        isScheduledRelease: card.archetype === "drought" || card.archetype === "cpi_macro",
      });
      // Detect whether this primary-source card represents a strictly newer official release/forecast date
      // than any prior submission on this market (so live-updating REST endpoints like WSV Pegelonline / NWS aren't false-blocked by static URL dedup)
      const latestPriorSubMs = existingSubmissions
        .map((s) => Date.parse(s.createdAt))
        .filter((ms) => Number.isFinite(ms))
        .sort((a, b) => a - b)
        .pop();
      const candPubMs = Date.parse(effectivePubIso);
      const isFreshOfficialUpdate = Boolean(
        existingSubmissions.length > 0 &&
          latestPriorSubMs !== undefined &&
          Number.isFinite(candPubMs) &&
          candPubMs > latestPriorSubMs,
      );

      const crowding = evaluateCrowdingGate({
        market,
        sourceUrl: card.sourceUrl,
        factText: card.factText,
        adapterId: card.adapterId,
        publishedAtIso: effectivePubIso,
        isCatalystBurst: opts?.isCatalystBurst,
        isFreshOfficialUpdate,
        existingSubmissions,
        localLogEntries: localEntries,
      });
      const oddsVelocity = this.oddsHistory.evaluateVelocity({
        market,
        claimedDirection: card.direction,
        modelEstimatedShiftPp: card.estimatedShiftPp,
        sourceAsOfDate: effectivePubIso,
        require60mHistory: cfg.mode === "live",
      });
      const gatekeeper = evaluateInformationGain({
        market,
        source,
        note: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        entryState,
        limits,
        existingSubmissions,
        localLogEntries: localEntries,
        approveThreshold: cfg.gatekeeperApproveThreshold,
        reviewThreshold: cfg.gatekeeperReviewThreshold,
        isFreshOfficialUpdate,
      });

      if (!resolutionSpec.passed && gatekeeper.verdict === "APPROVE") {
        gatekeeper.warnings.push(
          `Resolution Audit: ambiguous/missing spec fields (${resolutionSpec.ambiguousFields.join(", ")}) -> REVIEW.`,
        );
        gatekeeper.verdict = "REVIEW";
      }

      if (staleSource.decision === "BLOCK") {
        gatekeeper.hardBlocks.push(...staleSource.reasons.map((r) => `Stale-Source Guard: ${r}`));
        gatekeeper.verdict = "BLOCK";
      } else if (staleSource.decision === "REVIEW" && gatekeeper.verdict === "APPROVE") {
        gatekeeper.warnings.push(...staleSource.reasons.map((r) => `Stale-Source Guard: ${r}`));
        gatekeeper.verdict = "REVIEW";
      }

      const baseGateApproveBeforeAudit =
        gatekeeper.verdict === "APPROVE" &&
        gatekeeper.hardBlocks.length === 0 &&
        resolutionSpec.passed &&
        staleSource.decision === "PASS" &&
        crowding.decision === "PASS" &&
        oddsVelocity.decision === "PASS";

      if (audit.decision === "BLOCK") {
        gatekeeper.hardBlocks.push(...audit.reasons.map((r) => `Delta Auditor: ${r}`));
        gatekeeper.verdict = "BLOCK";
      } else if (audit.decision === "REVIEW" && gatekeeper.verdict === "APPROVE") {
        gatekeeper.warnings.push(...audit.reasons.map((r) => `Delta Auditor: ${r}`));
        gatekeeper.verdict = "REVIEW";
      }

      if (crowding.decision === "BLOCK") {
        gatekeeper.hardBlocks.push(...crowding.reasons.map((r) => `Crowding Gate: ${r}`));
        gatekeeper.verdict = "BLOCK";
      } else if (crowding.decision === "REVIEW" && gatekeeper.verdict === "APPROVE") {
        gatekeeper.warnings.push(...crowding.reasons.map((r) => `Crowding Gate: ${r}`));
        gatekeeper.verdict = "REVIEW";
      }

      if (oddsVelocity.decision === "REVIEW" && gatekeeper.verdict === "APPROVE") {
        gatekeeper.warnings.push(oddsVelocity.reason);
        gatekeeper.verdict = "REVIEW";
      }

      const csvAtt = bundle.attachments.find((a) => a.contentType === "text/csv");
      const cardContentHash = computePayloadContentHash(bundle.note, bundle.links, bundle.attachments);

      const pubMs = Date.parse(effectivePubIso);
      const isStrictlyFreshBurst =
        Boolean(card.stats?.freshLeadingIndicator) ||
        (Number.isFinite(pubMs) && Math.max(0, (Date.now() - pubMs) / 60_000) <= 15);
      const eligibleForDualAiFastTrack = Boolean(
        opts?.isCatalystBurst &&
          DUAL_AI_BURST_FAST_TRACK_ADAPTERS.has(card.adapterId) &&
          baseGateApproveBeforeAudit &&
          (audit.decision === "PASS" || audit.decision === "REVIEW") &&
          Math.abs(card.estimatedShiftPp) >= 5 &&
          isStrictlyFreshBurst &&
          gatekeeper.hardBlocks.length === 0,
      );

      // ONLY invoke Shadow Judge when candidate has ALREADY cleared all deterministic gates (APPROVE)
      // OR qualifies for the Catalyst-Burst Fast-Track (<=15m fresh, >=5pp shift, 0 blocks).
      // Zero tokens burned on stale / REVIEW / BLOCK candidates across poll cycles!
      const shadowCfg = {
        deltaLogPath: path.join(this.logDir, "delta-log.jsonl"),
        cachePath: path.join(this.logDir, "shadow-cache.json"),
        disableEnvFallback: cfg.mode === "demo",
      };
      const shadow =
        gatekeeper.verdict === "APPROVE" && gatekeeper.hardBlocks.length === 0
          ? await runShadowJudge({
              market,
              note: bundle.note,
              links: bundle.links,
              csvPreview: typeof csvAtt?.content === "string" ? csvAtt.content : undefined,
              claimedDirection: card.direction,
              priorVerdictRationales: priorRationales,
              deltaProb60mPp: oddsVelocity.deltaProb60mPp,
              deltaProb6hPp: oddsVelocity.deltaProb6hPp,
              sourceId: card.sourceId,
              asOfDate: card.asOfDate,
              contentHash: cardContentHash,
              config: shadowCfg,
            })
          : eligibleForDualAiFastTrack
            ? await runFastBurstShadowJudge({
                market,
                note: bundle.note,
                links: bundle.links,
                csvPreview: typeof csvAtt?.content === "string" ? csvAtt.content : undefined,
                claimedDirection: card.direction,
                deltaProb60mPp: oddsVelocity.deltaProb60mPp,
                deltaProb6hPp: oddsVelocity.deltaProb6hPp,
                sourceId: card.sourceId,
                asOfDate: card.asOfDate,
                contentHash: cardContentHash,
                minShiftPp: 5,
                config: shadowCfg,
              })
            : null;

      if (shadow && shadow.configured) {
        if (shadow.decision === "REJECT") {
          gatekeeper.hardBlocks.push(`Shadow Judge REJECT: ${shadow.rationale}`);
          gatekeeper.verdict = "BLOCK";
        } else if (shadow.decision === "REVIEW" && gatekeeper.verdict === "APPROVE") {
          gatekeeper.warnings.push(`Shadow Judge REVIEW: ${shadow.rationale}`);
          gatekeeper.verdict = "REVIEW";
        } else if (
          eligibleForDualAiFastTrack &&
          shadow.configured &&
          (shadow.fastTrackApproved || shadow.dualAiUnanimous) &&
          shadow.decision === "APPROVE" &&
          gatekeeper.hardBlocks.length === 0
        ) {
          gatekeeper.verdict = "APPROVE";
          const label = shadow.dualAiUnanimous
            ? "Dual-AI Catalyst-Burst Fast-Track UNANIMOUS APPROVE"
            : "Fast-Burst single-model APPROVE";
          gatekeeper.warnings.push(`${label}: ${shadow.rationale}`);
        }
      }

      const candidateId = `cand-${source.id}`;
      const existing = this.candidates.get(candidateId);
      const candidate: EvidenceCandidate = {
        id: candidateId,
        marketAddress: market.address,
        marketQuestion: market.question,
        language: source.language,
        direction: source.direction,
        adapterId: card.adapterId,
        auditorDecision: audit.decision,
        auditorReasons: audit.reasons,
        shadowJudge: shadow
          ? {
              configured: shadow.configured,
              decision: shadow.decision,
              estimatedShiftPp: shadow.estimatedShiftPp,
              noveltyScore: shadow.noveltyScore,
              rationale: shadow.rationale,
              dualAiUnanimous: shadow.dualAiUnanimous,
              fastTrackApproved: shadow.fastTrackApproved,
            }
          : undefined,
        crowding,
        oddsVelocity: {
          deltaProb60mPp: oddsVelocity.deltaProb60mPp,
          deltaProb6hPp: oddsVelocity.deltaProb6hPp,
          has60mHistory: oddsVelocity.has60mHistory,
          potDrop6hUsdc: oddsVelocity.potDrop6hUsdc,
          pricedInTriggered: oddsVelocity.pricedInTriggered,
          residualGapPp: oddsVelocity.residualGapPp,
          decision: oddsVelocity.decision,
          reason: oddsVelocity.reason,
        },
        resolutionAudit: {
          passed: resolutionSpec.passed,
          sourceAuthority: resolutionSpec.sourceAuthority,
          metric: resolutionSpec.metric,
          targetDate: resolutionSpec.targetDate,
          timezone: resolutionSpec.timezone,
          roundingRule: resolutionSpec.roundingRule,
          ambiguousFields: resolutionSpec.ambiguousFields,
          traps: resolutionSpec.traps,
        },
        staleSource: {
          passed: staleSource.passed,
          decision: staleSource.decision,
          sourceDate: staleSource.sourceDate,
          ageHours: staleSource.ageHours,
          zeroDeltaBlocked: staleSource.zeroDeltaBlocked,
          priorYearBlocked: staleSource.priorYearBlocked,
          reasons: staleSource.reasons,
        },
        derivedDeltaPp: card.estimatedShiftPp,
        source,
        composedNote: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        gatekeeper,
        status: existing?.status === "submitted" ? "submitted" : "discovered",
        submissionId: existing?.submissionId,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      const evScore = scoreEvNatsCandidate({
        candidate,
        market,
        priorSubmissionsOnMarket: existingSubmissions.length,
      });
      candidate.expectedNats = evScore.expectedNats;
      candidate.priorityScore = evScore.priorityScore;
      this.candidates.set(candidate.id, candidate);
      discovered.push(candidate);
    }

    // 3B. Fallback discovery (Demo corpus in Demo Mode; or discovery-only RSS/Tavily in Live Mode when no adapter matched)
    const shouldRunFallback = cfg.mode === "demo" || adapterRun.cards.length === 0;
    const sources = shouldRunFallback
      ? await discoverMultilingualSources({
          market,
          queries,
          config: this.config,
        })
      : [];

    // 4. Compose 4-part structured bundles & score fallback candidates via Gatekeeper
    for (const source of sources) {
      // Skip quarantined news/RSS domains in Live Mode
      if (cfg.mode === "live" && this.outcomeLoop.isDomainQuarantined(source.domain)) {
        continue;
      }

      const bundle = composeEvidenceBundle(market, source);
      const gatekeeper = evaluateInformationGain({
        market,
        source,
        note: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        entryState,
        limits,
        existingSubmissions,
        localLogEntries: localEntries,
        approveThreshold: cfg.gatekeeperApproveThreshold,
        reviewThreshold: cfg.gatekeeperReviewThreshold,
      });

      // Non-negotiable: NEVER auto-submit unstructured RSS or Tavily web snippets in Live Mode (cap at REVIEW)
      if (
        cfg.mode === "live" &&
        (source.id.startsWith("live-rss-") || source.id.startsWith("tavily-")) &&
        gatekeeper.verdict === "APPROVE"
      ) {
        gatekeeper.verdict = "REVIEW";
        gatekeeper.warnings.push("Discovery-only web/RSS snippet: verify primary record and exact date/country before submitting.");
      }

      const candidateId = `cand-${source.id}`;
      const existing = this.candidates.get(candidateId);
      const candidate: EvidenceCandidate = {
        id: candidateId,
        marketAddress: market.address,
        marketQuestion: market.question,
        language: source.language,
        direction: source.direction,
        adapterId: cfg.mode === "demo" ? "demo-corpus" : source.id.startsWith("tavily-") ? "tavily-discovery" : "rss-discovery-only",
        auditorDecision: cfg.mode === "demo" ? "PASS" : "REVIEW",
        auditorReasons:
          cfg.mode === "live" && source.id.startsWith("live-rss-")
            ? ["RSS headline is discovery-only; not primary-source evidence."]
            : [],
        source,
        composedNote: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        gatekeeper,
        status: existing?.status === "submitted" ? "submitted" : "discovered",
        submissionId: existing?.submissionId,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      this.candidates.set(candidate.id, candidate);
      discovered.push(candidate);
    }

    discovered.sort((a, b) => b.gatekeeper.totalScore - a.gatekeeper.totalScore);

    // 5. Optional autonomous submission of Gatekeeper-APPROVED candidates (blocked if standing trends RESTRICTED)
    const autoSubmitted: Submission[] = [];
    const standingPause = shouldPauseAutoSubmitForStanding(limits?.standing ?? entryState?.standing);
    if (opts?.autoSubmit && !standingPause.pause) {
      const maxPerMarket = opts.maxAutoSubmitPerMarket ?? (cfg.mode === "live" ? 1 : 2);
      const promotedAdapters = new Set(
        this.adapterScorecard
          .summarize()
          .filter((r) => r.calibratedStatus === "PROMOTED")
          .map((r) => r.adapterId),
      );
      const activeSubs = existingSubmissions.filter((s) => {
        const mk = s.markets.find(
          (m) => m.marketAddress.toLowerCase() === market.address.toLowerCase(),
        );
        const v = (mk?.verdict ?? "").trim().toLowerCase().replace(/\s+/g, "_");
        return mk?.status !== "not_accepted" && (v.length === 0 || v === "accepted");
      });
      const activeSubIds = new Set(activeSubs.map((s) => s.id));
      const priorDirs = Array.from(
        new Set(
          localEntries
            .filter(
              (e) =>
                e.kind === "submit" &&
                e.id &&
                activeSubIds.has(e.id) &&
                (e.direction === "yes" || e.direction === "no"),
            )
            .map((e) => (e.direction === "yes" ? "YES" : "NO")),
        ),
      );
      const priorMaxShiftOnMarket = localEntries
        .filter(
          (e) =>
            e.kind === "submit" &&
            e.id &&
            activeSubIds.has(e.id) &&
            "estimatedShiftPp" in e &&
            typeof e.estimatedShiftPp === "number",
        )
        .reduce(
          (max, e) =>
            Math.max(
              max,
              "estimatedShiftPp" in e && typeof e.estimatedShiftPp === "number"
                ? Math.abs(e.estimatedShiftPp)
                : 0,
            ),
          0,
        );
      let submittedHere = 0;
      for (const cand of discovered) {
        if (submittedHere >= maxPerMarket) break;
        if (cand.status === "submitted") continue;
        if (cand.gatekeeper.verdict !== "APPROVE") continue;
        if (cfg.mode === "live") {
          const ev = scoreEvNatsCandidate({
            candidate: cand,
            market,
            priorSubmissionsOnMarket: activeSubs.length,
            priorDirectionsOnMarket: priorDirs,
            priorMaxShiftOnMarket,
            isCatalystBurst: Boolean(opts.isCatalystBurst),
            promotedAdapters,
            entryStatePotUsdc: entryState
              ? baseUnitsToUsdc(entryState.judgementPotRemainingBaseUnits)
              : null,
          });
          if (
            !isAutopilotEligibleCandidate(
              cand,
              ev,
              "live",
              promotedAdapters,
              Boolean(opts.isCatalystBurst),
            )
          ) {
            continue;
          }
        }
        try {
          const sub = await this.submitCandidate(cand.id);
          autoSubmitted.push(sub);
          submittedHere += 1;
        } catch {
          // Stop auto-submitting on this market if cap/rate-limit hit
          break;
        }
      }
    }

    return {
      market,
      entryState,
      queries,
      candidates: discovered,
      autoSubmitted,
      matchedAdapterIds: adapterRun.matchedAdapterIds,
      primarySourceStatus: adapterRun.cards.length > 0 ? "ADAPTER_MATCHED" : "NO_PRIMARY_SOURCE",
    };
  }

  async submitCandidate(
    candidateId: string,
    overrides?: { note?: string; links?: string[]; forceOverride?: boolean },
  ): Promise<Submission> {
    const cand = this.candidates.get(candidateId);
    if (!cand) {
      throw new Error(`Candidate ${candidateId} not found.`);
    }
    if (cand.status === "submitted") {
      throw new Error(`Already submitted: candidate ${candidateId} was already dispatched.`);
    }

    const cfg = this.config.getInternal();
    const note = (overrides?.note ?? cand.composedNote).trim();
    const links = overrides?.links ?? cand.links;
    const payloadContentHash = computePayloadContentHash(note, links, cand.attachments);
    const idempotencyKey = computeDeterministicIdempotencyKey(cand.marketAddress, payloadContentHash);

    // Re-evaluate Gatekeeper right before dispatch so edited notes/links,
    // fresh local claims, updated entry-state, and Strike Shield are ALWAYS enforced!
    let freshEntryState: EntryState | null = null;
    try {
      freshEntryState = (await this.client.getEntryState(cand.marketAddress)).data;
    } catch (err) {
      if (cfg.mode === "live") {
        throw new DelphiApiError(
          503,
          "server_error",
          `Fail-closed preflight: unable to verify live entry-state before submit (${err instanceof Error ? err.message : String(err)}).`,
          true,
          null,
          null,
        );
      }
      freshEntryState = null;
    }
    let freshLimits = null;
    try {
      freshLimits = (await this.client.getLimits()).data;
    } catch (err) {
      if (cfg.mode === "live") {
        throw new DelphiApiError(
          503,
          "server_error",
          `Fail-closed preflight: unable to verify live limits/standing before submit (${err instanceof Error ? err.message : String(err)}).`,
          true,
          null,
          null,
        );
      }
      freshLimits = null;
    }
    let freshExisting: Submission[] = [];
    try {
      freshExisting = (
        await this.client.listSubmissions({ market: cand.marketAddress, limit: 50 })
      ).data.items;
    } catch (err) {
      if (cfg.mode === "live") {
        throw new DelphiApiError(
          503,
          "server_error",
          `Fail-closed preflight: unable to verify existing market submissions before submit (${err instanceof Error ? err.message : String(err)}).`,
          true,
          null,
          null,
        );
      }
      freshExisting = [];
    }
    const { markets } = await this.client.listMarkets();
    const freshMarket = markets.find(
      (m) => m.address.toLowerCase() === cand.marketAddress.toLowerCase(),
    );
    if (!freshMarket) {
      throw new Error(
        `Market ${cand.marketAddress} not found in live market list; refusing to skip Gatekeeper re-evaluation.`,
      );
    }
    const latestPriorSubMs = freshExisting
      .map((s) => Date.parse(s.createdAt))
      .filter((ms) => Number.isFinite(ms))
      .sort((a, b) => a - b)
      .pop();
    const candPubMs = Date.parse(cand.source.publishedAt ?? "");
    const isFreshOfficialUpdate = Boolean(
      cand.adapterId &&
        cand.adapterId !== "rss-discovery-only" &&
        cand.adapterId !== "tavily-discovery" &&
        freshExisting.length > 0 &&
        latestPriorSubMs !== undefined &&
        Number.isFinite(candPubMs) &&
        candPubMs > latestPriorSubMs,
    );
    const freshGate = evaluateInformationGain({
      market: freshMarket,
      source: cand.source,
      note,
      links,
      attachments: cand.attachments,
      entryState: freshEntryState,
      limits: freshLimits,
      existingSubmissions: freshExisting,
      localLogEntries: [
        ...(cfg.mode === "demo"
          ? this.client.simulator
              .getSeededLogEntries()
              .filter((e) => e.marketAddress.toLowerCase() === cand.marketAddress.toLowerCase())
          : []),
        ...this.evidenceLog
          .getForMarket(cand.marketAddress, cfg.mode)
          .filter((e) => !(e.kind === "claim" && e.idempotencyKey === idempotencyKey)),
      ],
      approveThreshold: cfg.gatekeeperApproveThreshold,
      reviewThreshold: cfg.gatekeeperReviewThreshold,
      isFreshOfficialUpdate,
    });

    // Preserve prior non-Gatekeeper hard blocks so submitCandidate() can never erase them
    if (cand.staleSource?.decision === "BLOCK") {
      const reasons =
        cand.staleSource.reasons.length > 0
          ? cand.staleSource.reasons.map((r) => `Stale-Source Guard: ${r}`)
          : ["Stale-Source Guard: Blocked stale source."];
      freshGate.hardBlocks.push(...reasons);
      freshGate.verdict = "BLOCK";
    }
    if (cand.auditorDecision === "BLOCK") {
      const reasons =
        cand.auditorReasons && cand.auditorReasons.length > 0
          ? cand.auditorReasons.map((r) => `Delta Auditor: ${r}`)
          : ["Delta Auditor: Blocked candidate."];
      freshGate.hardBlocks.push(...reasons);
      freshGate.verdict = "BLOCK";
    }
    if (cand.crowding?.decision === "BLOCK") {
      const reasons =
        cand.crowding.reasons.length > 0
          ? cand.crowding.reasons.map((r) => `Crowding Gate: ${r}`)
          : ["Crowding Gate: Market crowded."];
      freshGate.hardBlocks.push(...reasons);
      freshGate.verdict = "BLOCK";
    }
    if (cand.shadowJudge?.configured && cand.shadowJudge.decision === "REJECT") {
      freshGate.hardBlocks.push(`Shadow Judge REJECT: ${cand.shadowJudge.rationale}`);
      freshGate.verdict = "BLOCK";
    }

    cand.gatekeeper = freshGate;

    // In LIVE mode, ONLY explicitly allowlisted soft blocks (Off-topic / low relevance) may ever be overridden.
    // Cap, cutoff, hourly limit, stale-source, crowding, delta auditor, shadow REJECT, stance, dedup,
    // manipulation, PII, bookmaker, non-competition, and schema blocks can NEVER be overridden!
    const nonOverridableBlocks =
      cfg.mode === "live"
        ? cand.gatekeeper.hardBlocks.filter((b) => !OVERRIDABLE_LIVE_BLOCK_RE.test(b))
        : cand.gatekeeper.hardBlocks.filter((b) =>
            /manipulation|prompt-injection|Strike Shield|BLOCKED|Prohibited source|PII|1\.\.3 total items/i.test(
              b,
            ),
          );
    if (nonOverridableBlocks.length > 0) {
      throw new Error(
        `Safety-critical Gatekeeper block (cannot override): ${nonOverridableBlocks.join(" | ")}`,
      );
    }

    if (overrides?.forceOverride !== true && cand.gatekeeper.hardBlocks.length > 0) {
      throw new Error(
        `Blocked by Information-Gain Gatekeeper: ${cand.gatekeeper.hardBlocks.join(" | ")}`,
      );
    }

    // Write-ahead log: persist deterministic Idempotency-Key + WIP claim BEFORE POST /v1/submissions
    this.evidenceLog.append({
      kind: "claim",
      mode: cfg.mode,
      agentId: cfg.agentId,
      marketAddress: cand.marketAddress,
      claim: `${cand.adapterId ?? "adapter"}::${cand.source.keyMetricOrFact}`,
      language: cand.language,
      direction: cand.direction,
      links,
      idempotencyKey,
    });
    try {
      const { data: submission } = await this.client.submitEvidence({
        marketAddress: cand.marketAddress,
        note,
        links,
        files: cand.attachments,
        idempotencyKey,
        direction: cand.direction,
        language: cand.language,
        candidateId: cand.id,
        isFreshOfficialUpdate,
      });

      cand.status = "submitted";
      cand.submissionId = submission.id;

      this.evidenceLog.append({
        kind: "submit",
        mode: cfg.mode,
        agentId: cfg.agentId,
        marketAddress: cand.marketAddress,
        language: cand.language,
        direction: cand.direction,
        note,
        links,
        files: cand.attachments.map((a) => a.filename),
        idempotencyKey,
        id: submission.id,
        status: submission.status,
        verdict: submission.markets[0]?.verdict ?? null,
        bountyBaseUnits: submission.markets[0]?.bounty?.amount ?? null,
        estimatedShiftPp: cand.derivedDeltaPp ?? cand.gatekeeper.estimatedConfidenceDeltaPp,
        code: submission.code ?? null,
      });

      return submission;
    } catch (err) {
      // Log no_answer for network failures so caller can retry with same idempotencyKey
      this.evidenceLog.append({
        kind: "no_answer",
        mode: cfg.mode,
        agentId: cfg.agentId,
        marketAddress: cand.marketAddress,
        language: cand.language,
        direction: cand.direction,
        note,
        links,
        files: cand.attachments.map((a) => a.filename),
        idempotencyKey,
        id: null,
        status: "error",
      });
      throw err;
    }
  }

  /**
   * Scans all eligible competition markets in the 20%-80% odds sweet spot,
   * mines multilingual EN/AR/FR/ES primary records, and optionally auto-submits
   * Gatekeeper-approved candidates until qualification target (>=10 judged across >=3 markets) is reached.
   */
  async runScoutSweep(opts?: { autoSubmit?: boolean; maxPerMarket?: number; maxMarkets?: number }): Promise<{
    marketsScanned: number;
    candidatesDiscovered: number;
    submittedCount: number;
    qualification: QualificationProgress;
  }> {
    const { markets } = await this.client.listMarkets();
    const matchedMap = new Map<string, string[]>();
    for (const m of markets) {
      matchedMap.set(
        m.address.toLowerCase(),
        this.adapterRegistry.findMatchingAdapters(m).map((a) => a.id),
      );
    }
    const schedule = buildCatalystSchedule({
      markets,
      matchedAdapterByMarket: matchedMap,
    });
    const openByAddr = new Map(markets.map((m) => [m.address.toLowerCase(), m]));
    const eligible = schedule
      .filter((w) => w.windowStatus !== "CLOSED")
      .map((w) => openByAddr.get(w.marketAddress.toLowerCase()))
      .filter((m): m is CompetitionMarket => Boolean(m && m.isCompetitionMarket));

    const maxMarkets = opts?.maxMarkets ?? 15;
    const targets = eligible.slice(0, maxMarkets);
    let totalCandidates = 0;
    let totalSubmitted = 0;

    for (const m of targets) {
      const res = await this.scoutMarket(m, {
        autoSubmit: opts?.autoSubmit ?? false,
        maxAutoSubmitPerMarket: opts?.maxPerMarket ?? (this.config.getInternal().mode === "live" ? 1 : 2),
      });
      totalCandidates += res.candidates.length;
      totalSubmitted += res.autoSubmitted.length;
    }

    const qualification = await this.getQualificationProgress();
    return {
      marketsScanned: targets.length,
      candidatesDiscovered: totalCandidates,
      submittedCount: totalSubmitted,
      qualification,
    };
  }

  /**
   * Dry-run across all open competition markets using Primary Adapters + Delta Auditor + Gatekeeper.
   * NEVER submits anything to Delphi.
   */
  async runDryRunReport(opts?: { fetchFn?: typeof fetch }): Promise<{
    totalOpenMarkets: number;
    adapterMatchedMarkets: number;
    wouldSubmitCount: number;
    schedule: CatalystWindow[];
    rows: DryRunRow[];
  }> {
    const { markets } = await this.client.listMarkets();
    const matchedMap = new Map<string, string[]>();
    for (const m of markets) {
      matchedMap.set(
        m.address.toLowerCase(),
        this.adapterRegistry.findMatchingAdapters(m).map((a) => a.id),
      );
    }
    const schedule = buildCatalystSchedule({ markets, matchedAdapterByMarket: matchedMap });
    const openWindows = schedule.filter((w) => w.windowStatus !== "CLOSED");
    const mktByAddr = new Map(markets.map((m) => [m.address.toLowerCase(), m]));

    let limits = null;
    try {
      limits = (await this.client.getLimits()).data;
    } catch {
      limits = null;
    }
    const rateBudget = computeHourlyRateBudget({
      submitsLeftThisHour: limits?.submitsLeftThisHour ?? 5,
    });

    const rows: DryRunRow[] = [];
    let adapterMatchedMarkets = 0;
    let wouldSubmitCount = 0;

    for (const w of openWindows) {
      const market = mktByAddr.get(w.marketAddress.toLowerCase());
      if (!market) continue;

      const matched = this.adapterRegistry.findMatchingAdapters(market);
      if (matched.length === 0) {
        rows.push({
          marketAddress: market.address,
          question: market.question,
          yesPct: Math.round(market.odds.yes * 100),
          adapterId: "NONE",
          direction: "NEUTRAL",
          confidence: 0,
          estimatedShiftPp: 0,
          auditDecision: "SKIP",
          gatekeeperVerdict: "BLOCK",
          gatekeeperScore: 0,
          wouldSubmit: false,
          reason: "NO_PRIMARY_SOURCE (no deterministic adapter matched; RSS headlines blocked from auto-submit)",
          bundleItems: 0,
          hasCsv: false,
        });
        continue;
      }

      adapterMatchedMarkets += 1;
      const run = await this.adapterRegistry.runForMarket(market, {
        fetchFn: opts?.fetchFn,
        skipConditionalEtag: true,
      });
      if (run.cards.length === 0) {
        rows.push({
          marketAddress: market.address,
          question: market.question,
          yesPct: Math.round(market.odds.yes * 100),
          adapterId: matched[0]!.id,
          direction: "NEUTRAL",
          confidence: 0,
          estimatedShiftPp: 0,
          auditDecision: "SKIP",
          gatekeeperVerdict: "BLOCK",
          gatekeeperScore: 0,
          wouldSubmit: false,
          reason: "Adapter returned 0 cards (stale/outside forecast horizon or endpoint friction — see logs/adapter-friction.jsonl)",
          bundleItems: 0,
          hasCsv: false,
        });
        continue;
      }

      let entryState: EntryState | null = null;
      try {
        entryState = (await this.client.getEntryState(market.address)).data;
      } catch {
        entryState = null;
      }
      let existingSubmissions: Submission[] = [];
      try {
        existingSubmissions = (await this.client.listSubmissions({ market: market.address, limit: 20 })).data.items;
      } catch {
        existingSubmissions = [];
      }

      const card = run.cards[0]!;
      const source = evidenceCardToDiscoveredSource(card);
      const bundle = composeEvidenceBundle(market, source);
      const audit = auditEvidenceCard({ card, market, existingSubmissions });
      const gate = evaluateInformationGain({
        market,
        source,
        note: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        entryState,
        limits,
        existingSubmissions,
        localLogEntries: this.evidenceLog.getForMarket(market.address, this.config.getInternal().mode),
        approveThreshold: this.config.getInternal().gatekeeperApproveThreshold,
        reviewThreshold: this.config.getInternal().gatekeeperReviewThreshold,
      });

      const wouldSubmit =
        audit.decision === "PASS" &&
        gate.verdict === "APPROVE" &&
        gate.hardBlocks.length === 0 &&
        rateBudget.canRunCatalystSubmit;

      if (wouldSubmit) wouldSubmitCount += 1;

      const reason =
        audit.decision !== "PASS"
          ? `Audit ${audit.decision}: ${audit.reasons.join("; ")}`
          : gate.hardBlocks.length > 0
            ? `Gate BLOCK: ${gate.hardBlocks.join("; ")}`
            : gate.verdict !== "APPROVE"
              ? `Gate ${gate.verdict} (${gate.totalScore}/100)`
              : `READY (${gate.totalScore}/100, ${bundle.attachments.length ? "CSV attached" : "no CSV"})`;

      rows.push({
        marketAddress: market.address,
        question: market.question,
        yesPct: Math.round(market.odds.yes * 100),
        adapterId: card.adapterId,
        direction: card.direction,
        confidence: Number(card.confidence.toFixed(2)),
        estimatedShiftPp: card.estimatedShiftPp,
        auditDecision: audit.decision,
        gatekeeperVerdict: gate.verdict,
        gatekeeperScore: gate.totalScore,
        wouldSubmit,
        reason,
        bundleItems: gate.bundleItemCount,
        hasCsv: bundle.attachments.some((a) => a.contentType === "text/csv"),
      });
    }

    return {
      totalOpenMarkets: openWindows.length,
      adapterMatchedMarkets,
      wouldSubmitCount,
      schedule,
      rows,
    };
  }

  async getQualificationProgress(): Promise<QualificationProgress> {
    const cfg = this.config.getInternal();
    const { markets } = await this.client.listMarkets();
    let submissions: Submission[] = [];
    try {
      submissions = await this.client.listAllSubmissions();
    } catch {
      submissions = [];
    }
    let standing = null;
    try {
      standing = (await this.client.getLimits()).data.standing ?? null;
    } catch {
      standing = null;
    }
    const logEntries = this.evidenceLog.getAll(cfg.mode, 500);
    return computeQualificationProgress({
      submissions,
      markets,
      logEntries,
      standing,
    });
  }
}
