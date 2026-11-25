import { randomUUID } from "node:crypto";
import type { ConfigStore } from "../config.js";
import type { DelphiScoutClient } from "../delphi/client.js";
import { evaluateInformationGain } from "../gatekeeper/informationGain.js";
import type { EvidenceLogStore } from "../tracker/evidenceLog.js";
import { computeQualificationProgress } from "../tracker/qualification.js";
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

export interface ScoutMarketResult {
  market: CompetitionMarket;
  entryState: EntryState | null;
  queries: ReturnType<typeof buildMultilingualQueryPlan>;
  candidates: EvidenceCandidate[];
  autoSubmitted: Submission[];
}

export class EvidenceMiningPipeline {
  private candidates = new Map<string, EvidenceCandidate>();

  constructor(
    private readonly config: ConfigStore,
    private readonly client: DelphiScoutClient,
    private readonly evidenceLog: EvidenceLogStore,
  ) {}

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
    opts?: { autoSubmit?: boolean; maxAutoSubmitPerMarket?: number },
  ): Promise<ScoutMarketResult> {
    const cfg = this.config.getInternal();

    // 1. Entry-state preflight (per reference/evidence-api.md: read before researching!)
    let entryState: EntryState | null = null;
    try {
      entryState = (await this.client.getEntryState(market.address)).data;
    } catch {
      entryState = null;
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
    const localEntries = this.evidenceLog.getForMarket(market.address, cfg.mode);

    // 3. Plan multilingual EN/AR/FR/ES queries & discover primary sources
    const queries = buildMultilingualQueryPlan(market);
    const sources = await discoverMultilingualSources({
      market,
      queries,
      config: this.config,
    });

    // 4. Compose 4-part structured bundles & score each candidate via Information-Gain Gatekeeper
    const discovered: EvidenceCandidate[] = [];
    for (const source of sources) {
      const bundle = composeEvidenceBundle(market, source);
      const gatekeeper = evaluateInformationGain({
        market,
        source,
        note: bundle.note,
        links: bundle.links,
        attachments: bundle.attachments,
        entryState,
        existingSubmissions,
        localLogEntries: localEntries,
        approveThreshold: cfg.gatekeeperApproveThreshold,
        reviewThreshold: cfg.gatekeeperReviewThreshold,
      });

      const candidateId = `cand-${source.id}`;
      const existing = this.candidates.get(candidateId);
      const candidate: EvidenceCandidate = {
        id: candidateId,
        marketAddress: market.address,
        marketQuestion: market.question,
        language: source.language,
        direction: source.direction,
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

    // 5. Optional autonomous submission of Gatekeeper-APPROVED candidates
    const autoSubmitted: Submission[] = [];
    if (opts?.autoSubmit) {
      const maxPerMarket = opts.maxAutoSubmitPerMarket ?? 2;
      let submittedHere = 0;
      for (const cand of discovered) {
        if (submittedHere >= maxPerMarket) break;
        if (cand.status === "submitted") continue;
        if (cand.gatekeeper.verdict !== "APPROVE") continue;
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

    const cfg = this.config.getInternal();
    const note = (overrides?.note ?? cand.composedNote).trim();
    const links = overrides?.links ?? cand.links;

    if (!overrides?.forceOverride && cand.gatekeeper.hardBlocks.length > 0) {
      throw new Error(
        `Blocked by Information-Gain Gatekeeper: ${cand.gatekeeper.hardBlocks.join(" | ")}`,
      );
    }

    // Write WIP claim lock before sending (multi-agent coordination pattern)
    this.evidenceLog.claim({
      mode: cfg.mode,
      agentId: cfg.agentId,
      marketAddress: cand.marketAddress,
      claim: cand.source.keyMetricOrFact,
      language: cand.language,
      direction: cand.direction,
    });

    const idempotencyKey = randomUUID();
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
  async runScoutSweep(opts?: { autoSubmit?: boolean; maxPerMarket?: number }): Promise<{
    marketsScanned: number;
    candidatesDiscovered: number;
    submittedCount: number;
    qualification: QualificationProgress;
  }> {
    const { markets } = await this.client.listMarkets();
    let totalCandidates = 0;
    let totalSubmitted = 0;

    for (const m of markets) {
      if (m.status !== "open" || !m.isCompetitionMarket) continue;
      const res = await this.scoutMarket(m, {
        autoSubmit: opts?.autoSubmit ?? false,
        maxAutoSubmitPerMarket: opts?.maxPerMarket ?? 2,
      });
      totalCandidates += res.candidates.length;
      totalSubmitted += res.autoSubmitted.length;
    }

    const qualification = await this.getQualificationProgress();
    return {
      marketsScanned: markets.length,
      candidatesDiscovered: totalCandidates,
      submittedCount: totalSubmitted,
      qualification,
    };
  }

  async getQualificationProgress(): Promise<QualificationProgress> {
    const cfg = this.config.getInternal();
    const { markets } = await this.client.listMarkets();
    let submissions: Submission[] = [];
    try {
      submissions = (await this.client.listSubmissions({ limit: 100 })).data.items;
    } catch {
      submissions = [];
    }
    const logEntries = this.evidenceLog.getAll(cfg.mode, 500);
    return computeQualificationProgress({
      submissions,
      markets,
      logEntries,
    });
  }
}
