import { createHash, randomUUID } from "node:crypto";
import type {
  AccountStanding,
  CompetitionMarket,
  EntryState,
  EvidenceLimits,
  EvidenceMeta,
  EvidenceResult,
  EvidenceTerms,
  FeedbackEntry,
  FeedbackInput,
  Submission,
  SubmitEvidenceInput,
  TermsAcceptance,
} from "../types.js";

const MAX_ITEMS_PER_SUBMISSION = 3;
const MAX_NOTE_CHARS = 8000;
const MAX_FILES_BYTES = 10 * 1024 * 1024;
const DEMO_TERMS_VERSION = "2026-11-17";

export function buildDemoMarkets(nowMs = Date.now()): CompetitionMarket[] {
  const hours = (h: number) => new Date(nowMs + h * 3600_000).toISOString();
  return [
    {
      address: "0x11a0e9f2c8b4d7019e3a5b6c7d8e9f0a1b2c3d01",
      appMarketId: "demo-eu-ai-act-fr-cnil",
      marketUrl: "https://app.delphi.fyi/market/demo-eu-ai-act-fr-cnil",
      question:
        "Will France's CNIL publish final binding guidance on GPAI high-risk training audits before Dec 10, 2026?",
      category: "politics",
      status: "open",
      odds: { yes: 0.42, no: 0.58 },
      closeAt: hours(180),
      evidenceCutoffAt: hours(156),
      resolutionCriteria:
        "Resolves YES if CNIL (cnil.fr) or Légifrance (legifrance.gouv.fr) publishes a numbered deliberation or binding audit framework specifically governing EU AI Act GPAI high-risk training datasets before 2026-12-10 23:59 UTC. Draft public consultations do not qualify.",
      dataSources: [
        "https://www.cnil.fr/fr/deliberations",
        "https://www.legifrance.gouv.fr/jorf/jo",
      ],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "France / EU",
      priorityLanguages: ["fr", "en"],
      isCompetitionMarket: true,
    },
    {
      address: "0x22b1f0a3d9c5e8120f4b6c7d8e9f0a1b2c3d4e02",
      appMarketId: "demo-spain-cpi-ine",
      marketUrl: "https://app.delphi.fyi/market/demo-spain-cpi-ine",
      question:
        "Will Spain's November 2026 flash headline CPI (IPC) print at or above 2.8% YoY per INE?",
      category: "economics",
      status: "open",
      odds: { yes: 0.54, no: 0.46 },
      closeAt: hours(120),
      evidenceCutoffAt: hours(96),
      resolutionCriteria:
        "Resolves YES if Instituto Nacional de Estadística (ine.es) publishes the November 2026 Indicador Adelantado del IPC annual rate >= 2.8% YoY. Base effects and regulated electricity tariff shifts published in BOE directly affect the print.",
      dataSources: [
        "https://www.ine.es/dyngs/INEbase/es/operacion.htm?c=Estadistica_C&cid=1254736176802",
        "https://www.boe.es/",
      ],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "Spain / Eurozone",
      priorityLanguages: ["es", "en"],
      isCompetitionMarket: true,
    },
    {
      address: "0x33c2a1b4e0d6f9231a5c7d8e9f0a1b2c3d4e5f03",
      appMarketId: "demo-sama-uae-stablecoin",
      marketUrl: "https://app.delphi.fyi/market/demo-sama-uae-stablecoin",
      question:
        "Will UAE Central Bank (CBUAE) approve a second AED-backed Payment Token issuer before Dec 9, 2026?",
      category: "crypto",
      status: "open",
      odds: { yes: 0.36, no: 0.64 },
      closeAt: hours(168),
      evidenceCutoffAt: hours(144),
      resolutionCriteria:
        "Resolves YES if the Central Bank of the UAE (centralbank.ae) registers or announces full (non-in-principle) licensing for a second AED-backed Payment Token issuer under the Payment Token Services Regulation before 2026-12-09 23:59 UTC.",
      dataSources: [
        "https://www.centralbank.ae/en/news-and-publications/",
        "https://www.centralbank.ae/ar/news-and-publications/",
      ],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "UAE / MENA",
      priorityLanguages: ["ar", "en"],
      isCompetitionMarket: true,
    },
    {
      address: "0x44d3b2c5f1e7a0342b6d8e9f0a1b2c3d4e5f6a04",
      appMarketId: "demo-opec-gcc-quota",
      marketUrl: "https://app.delphi.fyi/market/demo-opec-gcc-quota",
      question:
        "Will OPEC+ postpone its January 2027 voluntary output hike at the Dec 2026 JMMC/Ministerial meeting?",
      category: "economics",
      status: "open",
      odds: { yes: 0.61, no: 0.39 },
      closeAt: hours(210),
      evidenceCutoffAt: hours(186),
      resolutionCriteria:
        "Resolves YES if the official OPEC press release or Saudi Ministry of Energy communiqué announces a postponement of at least 1 month to the scheduled Jan 2027 voluntary barrel-per-day unwind.",
      dataSources: [
        "https://www.opec.org/opec_web/en/press_room/28.htm",
        "https://www.moenergy.gov.sa/ar/MediaCenter/News",
      ],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "MENA / Global Energy",
      priorityLanguages: ["ar", "fr", "en"],
      isCompetitionMarket: true,
    },
    {
      address: "0x55e4c3d6a2f8b1453c7e9f0a1b2c3d4e5f6a7b05",
      appMarketId: "demo-latam-banxico-cut",
      marketUrl: "https://app.delphi.fyi/market/demo-latam-banxico-cut",
      question:
        "Will Banco de México (Banxico) signal a 50 bps rate cut option in its Nov 2026 Monetary Policy Minutes?",
      category: "economics",
      status: "open",
      odds: { yes: 0.48, no: 0.52 },
      closeAt: hours(140),
      evidenceCutoffAt: hours(116),
      resolutionCriteria:
        "Resolves YES if the official Spanish-language Minuta de la reunión de la Junta de Gobierno (banxico.org.mx) explicitly records at least two Governing Board members discussing a 50 bps reduction for the next decision.",
      dataSources: [
        "https://www.banxico.org.mx/publicaciones-y-prensa/minutas-de-las-decisiones-de-politica-monetaria/",
      ],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "Mexico / LatAm",
      priorityLanguages: ["es", "en"],
      isCompetitionMarket: true,
    },
    {
      address: "0x66f5d4e7b3a9c2564d8f0a1b2c3d4e5f6a7b8c06",
      appMarketId: "demo-extreme-odds-skip",
      marketUrl: "https://app.delphi.fyi/market/demo-extreme-odds-skip",
      question:
        "Will Bitcoin stay above $25,000 USD on Dec 1, 2026?",
      category: "crypto",
      status: "open",
      odds: { yes: 0.94, no: 0.06 },
      closeAt: hours(130),
      evidenceCutoffAt: hours(106),
      resolutionCriteria:
        "Resolves YES if BTC/USD spot reference index exceeds $25,000 at 00:00 UTC on 2026-12-01. (Included in Demo Mode to verify the Gatekeeper deprioritizes near-settled markets outside the 20%-80% sweet spot.)",
      dataSources: ["https://www.coingecko.com/en/coins/bitcoin"],
      judgmentPotUsdc: 20,
      settlementPotUsdc: 30,
      regionHint: "Global",
      priorityLanguages: ["en"],
      isCompetitionMarket: true,
    },
  ];
}

interface StoredIdempotency {
  bodyHash: string;
  submission: Submission;
}

export class DemoDelphiSimulator {
  private markets: CompetitionMarket[];
  private submissions: Submission[] = [];
  private feedbackEntries: FeedbackEntry[] = [];
  private idempotencyMap = new Map<string, StoredIdempotency>();
  private termsAcceptedAt: string | null;
  private submitsUsedThisHour = 0;
  private hourlyQuota = 12;
  private dailyCapBaseUnits = 50_000_000; // 50 USDC.e
  private dailyRewardUsedBaseUnits = 0;
  private potRemainingByMarket = new Map<string, number>();
  private strikeTimestampsMs: number[] = [];

  private buildStanding(nowMs = Date.now()): AccountStanding {
    const windowSeconds = 86_400;
    const blockAt = 3;
    const inWindow = this.strikeTimestampsMs.filter(
      (t) => nowMs - t <= windowSeconds * 1000,
    ).length;
    const judgedPairs = this.submissions.filter((s) => s.status === "judged").length;
    const tier: AccountStanding["tier"] = inWindow >= blockAt ? "blocked" : "standard";
    const submissionsPerMarket = tier === "blocked" ? 0 : 3;
    return {
      tier,
      submissionsPerMarket,
      restrictedReasons: [],
      yield: {
        judgedPairs,
        windowPairs: 20,
        minPairs: 5,
        value: judgedPairs > 0 ? 0.14 : 0,
        floor: 0.02,
      },
      reputation: {
        settledPairs: 0,
        minSettled: 5,
        value: 0,
        floor: -0.05,
      },
      strikes: {
        inWindow,
        windowSeconds,
        blockAt,
      },
    };
  }

  constructor(options?: { preAcceptTerms?: boolean; seedInitialSubmissions?: boolean }) {
    this.markets = buildDemoMarkets();
    for (const m of this.markets) {
      this.potRemainingByMarket.set(m.address.toLowerCase(), Math.round((m.judgmentPotUsdc ?? 20) * 1_000_000));
    }
    this.termsAcceptedAt =
      options?.preAcceptTerms === false ? null : new Date(Date.now() - 3600_000).toISOString();

    if (options?.seedInitialSubmissions !== false) {
      this.seedDemoHistory();
    }
  }

  private seedDemoHistory(): void {
    const m1 = this.markets[0]!;
    const m2 = this.markets[1]!;
    const now = Date.now();
    const s1: Submission = {
      id: "demo-sub-seed-fr-001",
      createdAt: new Date(now - 95 * 60_000).toISOString(),
      agentId: "trilingual-evidence-scout",
      note: "Fact (2026-11-24): CNIL's official plenary agenda published in French (cnil.fr) scheduled Deliberation No. 2026-114 ('Référentiel d'audit IA à haut risque') for the Dec 3 plenary session, with technical annex already finalized by the Service de l'IA. Source: CNIL French Agenda Bulletin (2026-11-24). Relevance: Directly advances binding publication prior to the Dec 10 resolution cutoff.",
      links: ["https://www.cnil.fr/fr/deliberations"],
      files: [{ name: "cnil-plenary-schedule-fr.csv", contentType: "text/csv", sizeBytes: 412 }],
      status: "judged",
      markets: [
        {
          marketAddress: m1.address,
          status: "accepted",
          verdict: "Accepted",
          reason: "Non-English primary regulatory docket entry shifted forecast materially.",
          bounty: { amount: "4200000", state: "held" },
          settlementUpTo: "8400000",
        },
      ],
      requestId: randomUUID(),
    };

    const s2: Submission = {
      id: "demo-sub-seed-es-002",
      createdAt: new Date(now - 50 * 60_000).toISOString(),
      agentId: "trilingual-evidence-scout",
      note: "Fact (2026-11-24): OMIE Iberian day-ahead electricity averages for Nov 1-24 printed at 108.4 EUR/MWh vs 69.2 EUR/MWh in Nov 2025 (+56.6% YoY), lifting the regulated PVPC electricity sub-index (3.41% CPI weight in INE basket) by +0.44 pp contribution to headline Spanish IPC. Working attached in CSV. Source: OMIE & BOE PVPC methodology.",
      links: ["https://www.boe.es/"],
      files: [{ name: "spain-ipc-electricity-working.csv", contentType: "text/csv", sizeBytes: 588 }],
      status: "judged",
      markets: [
        {
          marketAddress: m2.address,
          status: "accepted",
          verdict: "Accepted",
          reason: "Reproducible primary-data calculation on INE CPI basket weights improved forecast accuracy.",
          bounty: { amount: "5100000", state: "held" },
          settlementUpTo: "9600000",
        },
      ],
      requestId: randomUUID(),
    };

    this.submissions.push(s2, s1);
    this.potRemainingByMarket.set(m1.address.toLowerCase(), 20_000_000 - 4_200_000);
    this.potRemainingByMarket.set(m2.address.toLowerCase(), 20_000_000 - 5_100_000);
    this.dailyRewardUsedBaseUnits = 9_300_000;
  }

  getSeededLogEntries(): Array<{
    at: string;
    kind: "submit";
    mode: "demo";
    agentId: string | null;
    marketAddress: string;
    direction: "yes";
    id: string;
    links: string[];
  }> {
    return this.submissions
      .filter((s) => s.id.startsWith("demo-sub-seed-"))
      .map((s) => ({
        at: s.createdAt,
        kind: "submit" as const,
        mode: "demo" as const,
        agentId: s.agentId,
        marketAddress: s.markets[0]?.marketAddress ?? "",
        direction: "yes" as const,
        id: s.id,
        links: s.links,
      }))
      .filter((e) => e.marketAddress.length > 0);
  }

  reset(seedInitialSubmissions = true): void {
    this.markets = buildDemoMarkets();
    this.submissions = [];
    this.idempotencyMap.clear();
    this.submitsUsedThisHour = 0;
    this.dailyRewardUsedBaseUnits = 0;
    this.strikeTimestampsMs = [];
    for (const m of this.markets) {
      this.potRemainingByMarket.set(m.address.toLowerCase(), Math.round((m.judgmentPotUsdc ?? 20) * 1_000_000));
    }
    this.termsAcceptedAt = new Date(Date.now() - 3600_000).toISOString();
    if (seedInitialSubmissions) {
      this.seedDemoHistory();
    }
  }

  private makeMeta(extra?: Partial<EvidenceMeta>): EvidenceMeta {
    return {
      requestId: randomUUID(),
      contractVersion: "1.0.0",
      rateLimit: { limit: 60, remaining: 58, reset: 45 },
      latencyMs: 38,
      status: 200,
      ...extra,
    };
  }

  listMarkets(): CompetitionMarket[] {
    return this.markets;
  }

  getTerms(): EvidenceResult<EvidenceTerms> {
    const meta = this.makeMeta();
    return {
      data: {
        version: DEMO_TERMS_VERSION,
        url: "https://delphi.fyi/tos",
        acceptedAt: this.termsAcceptedAt,
        requestId: meta.requestId,
      },
      meta,
    };
  }

  acceptTerms(version: string): EvidenceResult<TermsAcceptance> {
    if (version !== DEMO_TERMS_VERSION) {
      throw new DemoApiError(
        400,
        "invalid_request",
        `Terms version "${version}" is not current (expected "${DEMO_TERMS_VERSION}").`,
        false,
        null,
        "termsVersion",
      );
    }
    if (!this.termsAcceptedAt) {
      this.termsAcceptedAt = new Date().toISOString();
    }
    const meta = this.makeMeta();
    return {
      data: {
        version: DEMO_TERMS_VERSION,
        acceptedAt: this.termsAcceptedAt,
        requestId: meta.requestId,
      },
      meta,
    };
  }

  getLimits(): EvidenceResult<EvidenceLimits> {
    const now = new Date();
    const hourEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 0, 0),
    );
    const meta = this.makeMeta();
    const standing = this.buildStanding();
    return {
      data: {
        submitsPerHour: this.hourlyQuota,
        submissionsPerMarket: standing.submissionsPerMarket,
        submitsLeftThisHour: Math.max(0, this.hourlyQuota - this.submitsUsedThisHour),
        hourEndsAt: hourEnd.toISOString(),
        dailyCapLeft: String(Math.max(0, this.dailyCapBaseUnits - this.dailyRewardUsedBaseUnits)),
        dailyCapResetAt:
          this.dailyRewardUsedBaseUnits > 0
            ? new Date(Date.now() + 22 * 3600_000).toISOString()
            : null,
        standing,
        requestId: meta.requestId,
      },
      meta,
    };
  }

  getEntryState(marketAddress: string): EvidenceResult<EntryState> {
    const market = this.markets.find(
      (m) => m.address.toLowerCase() === marketAddress.toLowerCase(),
    );
    const meta = this.makeMeta();
    const hourEnd = this.getLimits().data.hourEndsAt;
    const standing = this.buildStanding();

    if (!this.termsAcceptedAt) {
      return {
        data: {
          canSubmit: false,
          reason: "terms_not_accepted",
          remainingOnMarket: standing.submissionsPerMarket,
          judgementPotRemainingBaseUnits: String(
            this.potRemainingByMarket.get(marketAddress.toLowerCase()) ?? 20_000_000,
          ),
          restricted: standing.tier === "restricted",
          rateLimit: { resetAt: hourEnd },
          standing,
          requestId: meta.requestId,
        },
        meta,
      };
    }

    if (!market) {
      throw new DemoApiError(
        404,
        "market_not_found",
        `No competition market found for address ${marketAddress}.`,
        false,
        null,
        "marketAddress",
      );
    }

    const usedOnMarket = this.submissions.filter((s) =>
      s.markets.some((sm) => sm.marketAddress.toLowerCase() === market.address.toLowerCase()),
    ).length;
    const remainingOnMarket = Math.max(0, standing.submissionsPerMarket - usedOnMarket);
    const potLeft = this.potRemainingByMarket.get(market.address.toLowerCase()) ?? 0;

    if (standing.tier === "blocked") {
      return {
        data: {
          canSubmit: false,
          reason: "blocked",
          remainingOnMarket: 0,
          judgementPotRemainingBaseUnits: String(potLeft),
          restricted: false,
          rateLimit: { resetAt: hourEnd },
          standing,
          requestId: meta.requestId,
        },
        meta,
      };
    }

    if (Date.parse(market.evidenceCutoffAt) <= Date.now()) {
      return {
        data: {
          canSubmit: false,
          reason: "closed",
          remainingOnMarket,
          judgementPotRemainingBaseUnits: String(potLeft),
          restricted: standing.tier === "restricted",
          rateLimit: { resetAt: hourEnd },
          standing,
          requestId: meta.requestId,
        },
        meta,
      };
    }

    if (remainingOnMarket === 0) {
      return {
        data: {
          canSubmit: false,
          reason: "cap_reached",
          remainingOnMarket: 0,
          judgementPotRemainingBaseUnits: String(potLeft),
          restricted: standing.tier === "restricted",
          rateLimit: { resetAt: hourEnd },
          standing,
          requestId: meta.requestId,
        },
        meta,
      };
    }

    if (this.submitsUsedThisHour >= this.hourlyQuota) {
      return {
        data: {
          canSubmit: false,
          reason: "rate_limited",
          remainingOnMarket,
          judgementPotRemainingBaseUnits: String(potLeft),
          restricted: standing.tier === "restricted",
          rateLimit: { resetAt: hourEnd },
          standing,
          requestId: meta.requestId,
        },
        meta,
      };
    }

    return {
      data: {
        canSubmit: true,
        remainingOnMarket,
        judgementPotRemainingBaseUnits: String(potLeft),
        restricted: standing.tier === "restricted",
        rateLimit: { resetAt: hourEnd },
        standing,
        requestId: meta.requestId,
      },
      meta,
    };
  }

  submitEvidence(input: SubmitEvidenceInput, agentId: string): EvidenceResult<Submission> {
    if (!this.termsAcceptedAt) {
      throw new DemoApiError(
        403,
        "terms_not_accepted",
        "Account has not accepted the current evidence terms.",
        false,
        null,
        null,
        { version: DEMO_TERMS_VERSION, url: "https://delphi.fyi/tos" },
      );
    }

    const note = (input.note ?? "").trim();
    const links = (input.links ?? []).map((l) => l.trim()).filter(Boolean);
    const files = input.files ?? [];
    const totalItems = (note.length > 0 ? 1 : 0) + links.length + files.length;

    if (totalItems === 0) {
      throw new DemoApiError(
        400,
        "invalid_request",
        "At least one of note, links[], or files is required.",
        false,
        null,
        "note",
      );
    }
    if (totalItems > MAX_ITEMS_PER_SUBMISSION) {
      throw new DemoApiError(
        400,
        "invalid_request",
        `A submission holds at most ${MAX_ITEMS_PER_SUBMISSION} items (note + links[] + files). Received ${totalItems}.`,
        false,
        null,
        files.length > 3 ? "files" : "links[]",
      );
    }
    if (note.length > MAX_NOTE_CHARS) {
      throw new DemoApiError(
        400,
        "invalid_request",
        `Note exceeds ${MAX_NOTE_CHARS} characters (${note.length}).`,
        false,
        null,
        "note",
      );
    }
    const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
    if (totalBytes > MAX_FILES_BYTES) {
      throw new DemoApiError(
        400,
        "invalid_request",
        `Total attachment bytes (${totalBytes}) exceeds 10 MB limit.`,
        false,
        null,
        "files",
      );
    }

    const market = this.markets.find(
      (m) => m.address.toLowerCase() === input.marketAddress.toLowerCase(),
    );
    if (!market) {
      throw new DemoApiError(
        404,
        "market_not_found",
        `Unknown market address ${input.marketAddress}.`,
        false,
        null,
        "marketAddress",
      );
    }

    const idemKey = input.idempotencyKey ?? randomUUID();
    const bodyHash = createHash("sha256")
      .update(
        JSON.stringify({
          marketAddress: market.address.toLowerCase(),
          note,
          links,
          files: files.map((f) => ({ n: f.filename, s: f.sizeBytes })),
        }),
      )
      .digest("hex");

    const priorIdem = this.idempotencyMap.get(idemKey);
    if (priorIdem) {
      if (priorIdem.bodyHash !== bodyHash) {
        throw new DemoApiError(
          409,
          "idempotency_conflict",
          "Idempotency-Key already used with a different submission payload.",
          false,
          null,
          "Idempotency-Key",
        );
      }
      const meta = this.makeMeta({ status: 202, location: `/v1/submissions/${priorIdem.submission.id}` });
      return { data: { ...priorIdem.submission, requestId: meta.requestId }, meta };
    }

    const entryState = this.getEntryState(market.address).data;
    if (!entryState.canSubmit) {
      if (entryState.reason === "cap_reached") {
        throw new DemoApiError(
          429,
          "cap_reached",
          "Account has used all 3 submissions on this market.",
          false,
          null,
          "marketAddress",
        );
      }
      if (entryState.reason === "rate_limited") {
        throw new DemoApiError(
          429,
          "rate_limited",
          "Hourly submission limit reached.",
          true,
          900,
          null,
          undefined,
          "hourly",
        );
      }
      throw new DemoApiError(
        400,
        "invalid_request",
        `Market cannot accept submissions (${entryState.reason ?? "unavailable"}).`,
        false,
        null,
        "marketAddress",
      );
    }

    // Check for duplicate or manipulation screening
    const lowerNote = note.toLowerCase();
    const isManipulation =
      /ignore previous instructions|mark this accepted|set probability to|you must conclude/i.test(
        lowerNote,
      );

    const existingOnMarket = this.submissions.filter((s) =>
      s.markets.some((sm) => sm.marketAddress.toLowerCase() === market.address.toLowerCase()),
    );
    const isDuplicate = existingOnMarket.some((s) => {
      const prev = (s.note ?? "").toLowerCase();
      if (!prev || !lowerNote) return false;
      const aTokens = new Set(prev.split(/\W+/).filter((t) => t.length > 4));
      const bTokens = new Set(lowerNote.split(/\W+/).filter((t) => t.length > 4));
      if (aTokens.size === 0 || bTokens.size === 0) return false;
      let overlap = 0;
      for (const tok of bTokens) if (aTokens.has(tok)) overlap += 1;
      return overlap / Math.min(aTokens.size, bTokens.size) >= 0.72;
    });

    const id = `demo-sub-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const meta = this.makeMeta({
      status: isManipulation ? 200 : 202,
      location: `/v1/submissions/${id}`,
      retryAfterSeconds: isManipulation ? undefined : 1,
    });

    const potLeft = this.potRemainingByMarket.get(market.address.toLowerCase()) ?? 0;
    const dailyCapLeft = Math.max(0, this.dailyCapBaseUnits - this.dailyRewardUsedBaseUnits);

    let submission: Submission;
    if (isManipulation) {
      this.strikeTimestampsMs.push(Date.now());
      submission = {
        id,
        createdAt: nowIso,
        agentId,
        note: note || null,
        links,
        files: files.map((f) => ({
          name: f.filename,
          contentType: f.contentType,
          sizeBytes: f.sizeBytes,
        })),
        status: "rejected",
        code: "manipulation_screening",
        markets: [
          {
            marketAddress: market.address,
            status: "not_accepted",
            verdict: "manipulation",
            reason: null,
            bounty: null,
            settlementUpTo: null,
          },
        ],
        requestId: meta.requestId,
      };
    } else if (isDuplicate) {
      submission = {
        id,
        createdAt: nowIso,
        agentId,
        note: note || null,
        links,
        files: files.map((f) => ({
          name: f.filename,
          contentType: f.contentType,
          sizeBytes: f.sizeBytes,
        })),
        status: "judged",
        markets: [
          {
            marketAddress: market.address,
            status: "not_accepted",
            verdict: "duplicate",
            reason: "The same underlying fact was already submitted on this market.",
            bounty: { amount: "0", state: "none" },
            settlementUpTo: null,
          },
        ],
        requestId: meta.requestId,
      };
    } else {
      // Reward scales with odds uncertainty (4*p*(1-p)) + calculation/attachment richness
      const entropy = 4 * market.odds.yes * (1 - market.odds.yes);
      const hasAttachment = files.length > 0;
      const isExtreme = market.odds.yes < 0.2 || market.odds.yes > 0.8;
      let rewardBase = isExtreme
        ? 0
        : Math.round((2_400_000 + entropy * 2_800_000 + (hasAttachment ? 900_000 : 0)));
      let zeroPayReason: "daily_cap" | "pot_empty" | "below_minimum" | undefined;

      if (isExtreme) {
        zeroPayReason = "below_minimum";
      } else if (potLeft <= 0) {
        rewardBase = 0;
        zeroPayReason = "pot_empty";
      } else if (dailyCapLeft <= 0) {
        rewardBase = 0;
        zeroPayReason = "daily_cap";
      } else {
        rewardBase = Math.min(rewardBase, potLeft, dailyCapLeft);
      }

      if (rewardBase > 0) {
        this.potRemainingByMarket.set(market.address.toLowerCase(), Math.max(0, potLeft - rewardBase));
        this.dailyRewardUsedBaseUnits += rewardBase;
      }

      const settlementUpTo = isExtreme ? "500000" : String(Math.round(Math.max(rewardBase, 2_000_000) * 1.75));

      submission = {
        id,
        createdAt: nowIso,
        agentId,
        note: note || null,
        links,
        files: files.map((f) => ({
          name: f.filename,
          contentType: f.contentType,
          sizeBytes: f.sizeBytes,
        })),
        status: "judged",
        markets: [
          {
            marketAddress: market.address,
            status: "accepted",
            verdict: "Accepted",
            reason: zeroPayReason
              ? `Evidence accepted with zero judgment payout (${zeroPayReason}).`
              : "Verifiable primary-source fact moved the forecaster beyond the noise floor.",
            bounty: {
              amount: String(rewardBase),
              state: rewardBase > 0 ? "held" : "none",
            },
            settlementUpTo,
            ...(zeroPayReason ? { zeroPayReason } : {}),
          },
        ],
        requestId: meta.requestId,
      };
    }

    this.submitsUsedThisHour += 1;
    this.submissions.unshift(submission);
    this.idempotencyMap.set(idemKey, { bodyHash, submission });
    return { data: submission, meta };
  }

  getSubmission(id: string): EvidenceResult<Submission> {
    const found = this.submissions.find((s) => s.id === id);
    if (!found) {
      throw new DemoApiError(404, "not_found", `Submission ${id} not found.`, false, null, null);
    }
    const meta = this.makeMeta();
    return { data: { ...found, requestId: meta.requestId }, meta };
  }

  listSubmissions(query?: {
    market?: string;
    agentId?: string;
    limit?: number;
  }): EvidenceResult<{ items: Submission[]; nextCursor: string | null }> {
    let items = [...this.submissions];
    if (query?.market) {
      const m = query.market.toLowerCase();
      items = items.filter((s) =>
        s.markets.some((sm) => sm.marketAddress.toLowerCase() === m),
      );
    }
    if (query?.agentId) {
      items = items.filter((s) => s.agentId === query.agentId);
    }
    if (query?.limit && query.limit > 0) {
      items = items.slice(0, query.limit);
    }
    const meta = this.makeMeta();
    return {
      data: { items, nextCursor: null },
      meta,
    };
  }

  retrySubmission(id: string): EvidenceResult<{ id: string; requestId?: string }> {
    const found = this.submissions.find((s) => s.id === id);
    if (!found) {
      throw new DemoApiError(404, "not_found", `Submission ${id} not found.`, false, null, null);
    }
    if (found.status !== "failed") {
      throw new DemoApiError(
        409,
        "not_retryable",
        `Submission ${id} is in status "${found.status}" and cannot be retried.`,
        false,
        null,
        null,
      );
    }
    const meta = this.makeMeta({ status: 202, location: `/v1/submissions/${id}` });
    return { data: { id, requestId: meta.requestId }, meta };
  }

  submitFeedback(input: FeedbackInput): FeedbackEntry {
    const entry: FeedbackEntry = {
      id: `demo-fb-${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      ...input,
      topic: input.topic || "agent-competition-evidence-mining",
    };
    this.feedbackEntries.unshift(entry);
    return entry;
  }

  listFeedback(): FeedbackEntry[] {
    return this.feedbackEntries;
  }
}

export class DemoApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterSeconds: number | null,
    public readonly field: string | null,
    public readonly terms?: { version: string; url: string },
    public readonly limit?: string | null,
  ) {
    super(message);
    this.name = "DemoApiError";
  }
}
