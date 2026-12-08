import type { CompetitionMarket } from "../types.js";
import { sha1Short, stripEmails, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

interface IetfRevHistory {
  name: string;
  rev: string;
  published: string;
  url: string;
  pages?: number;
}

interface IetfDocJson {
  name: string;
  rev: string;
  pages?: number;
  time: string;
  state?: string;
  iesg_state?: string;
  title?: string;
  ad?: string;
  shepherd?: string;
  expires?: string;
  rev_history?: IetfRevHistory[];
}

export function extractIetfDraftSlug(text: string): string | null {
  const m = text.match(/\bdraft-[a-z0-9-]+/i);
  return m ? m[0]!.toLowerCase().replace(/-\d{2}$/, "") : null;
}

export const ietfDatatrackerAdapter: PrimaryAdapter = {
  id: "ietf-datatracker",
  name: "IETF Datatracker Draft & IESG State API",
  archetype: "ietf_standards",
  endpoint: "https://datatracker.ietf.org/doc/<slug>/doc.json",
  lastVerified: "2026-11-28",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`;
    return extractIetfDraftSlug(text) !== null || /datatracker\.ietf\.org/i.test(text);
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const slug = extractIetfDraftSlug(`${market.question} ${(market.dataSources ?? []).join(" ")}`);
    if (!slug) return [];

    const url = `https://datatracker.ietf.org/doc/${slug}/doc.json`;
    const prevState = ctx.stateStore.get(this.id, market.address);
    const headers: Record<string, string> = {
      "User-Agent": "TriLingualEvidenceScout/1.0",
      Accept: "application/json",
    };
    if (!ctx.skipConditionalEtag && prevState?.etag) headers["If-None-Match"] = prevState.etag;

    const res = await ctx
      .fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) })
      .catch(() => null);

    if (!res) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: url,
        status: 0,
        reason: "Network timeout fetching IETF Datatracker doc.json",
      });
      return [];
    }
    if (res.status === 304) return [];
    if (!res.ok) {
      ctx.logFriction({
        adapterId: this.id,
        marketAddress: market.address,
        endpoint: url,
        status: res.status,
        reason: `IETF doc.json returned HTTP ${res.status}`,
      });
      return [];
    }

    const doc = (await res.json()) as IetfDocJson;
    if (!doc.name || !doc.rev) return [];

    const revHistory = Array.isArray(doc.rev_history) ? doc.rev_history : [];
    const recentRevs14d = revHistory.filter((r) => {
      const ms = Date.parse(r.published);
      return Number.isFinite(ms) && ctx.nowMs - ms <= 14 * 24 * 3600_000;
    });
    const revNum = Number(doc.rev);
    const adName = stripEmails(doc.ad ?? "Unknown AD");
    const shepherdName = stripEmails(doc.shepherd ?? "Unknown Shepherd");
    const iesgState = doc.iesg_state ?? doc.state ?? "Unknown";
    const rawTime = doc.time ? doc.time.trim().replace(" ", "T") : "";
    const lastUploadIso = rawTime
      ? /(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawTime)
        ? rawTime
        : `${rawTime}Z`
      : new Date(ctx.nowMs).toISOString();
    const asOfDate = lastUploadIso.slice(0, 10);
    const nowIso = new Date(ctx.nowMs).toISOString();

    // Active IESG Evaluation with rapid revision churn (>=2 revisions in 14d, especially rev >= 15)
    // signals unresolved IESG review comments & elevated DISCUSS likelihood.
    const hasDiscuss = /discuss/i.test(iesgState);
    const inIesgEval = /iesg evaluation/i.test(iesgState);
    const alreadyApproved = !hasDiscuss && /approved|rfc ed queue|published/i.test(iesgState);
    let direction: EvidenceCard["direction"] = "NEUTRAL";
    if (hasDiscuss) {
      direction = "YES";
    } else if (alreadyApproved) {
      direction = "NO";
    } else if (inIesgEval && recentRevs14d.length >= 2) {
      direction = "YES";
    } else if (inIesgEval) {
      direction = "YES";
    }

    const csvRows: string[][] = [
      ["draft", "rev", "published_utc", "pages", "iesg_state"],
      ...revHistory.slice(-10).map((r) => [
        r.name,
        r.rev,
        r.published,
        String(r.pages ?? doc.pages ?? ""),
        iesgState,
      ]),
    ];

    const factText =
      `IETF Datatracker official JSON for ${doc.name} shows current revision -${doc.rev} (${revHistory.length} total revisions; ` +
      `${recentRevs14d.length} revision(s) uploaded in the last 14 days, latest on ${asOfDate}), ` +
      `currently in IESG state "${iesgState}" under AD ${adName} (shepherd: ${shepherdName}).`;

    const whyNew =
      `Back-to-back draft revision(s) up to -${doc.rev} (${asOfDate}) while in "${iesgState}" ` +
      `(${recentRevs14d.length} uploads in 14 days) indicate active unresolved IESG ballot review activity right before the cutoff` +
      (prevState?.lastNumericValue !== undefined && Number.isFinite(revNum)
        ? ` (rev delta: +${revNum - prevState.lastNumericValue})`
        : ".");

    const resolutionRelevance =
      `Queries the official IETF Datatracker JSON endpoint for ${doc.name} to track IESG Evaluation state ("${iesgState}"), revision -${doc.rev} (${asOfDate}), and review churn directly bearing on whether an IESG member records a DISCUSS before cutoff.`;

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      etag: res.headers.get("etag") ?? undefined,
      payloadHash: sha1Short(`${doc.rev}-${iesgState}-${doc.time}`),
      lastNumericValue: Number.isFinite(revNum) ? revNum : undefined,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${sha1Short(`${market.address}-${doc.rev}-${iesgState}`)}`,
        adapterId: this.id,
        archetype: "ietf_standards",
        sourceUrl: url,
        publisher: "IETF Datatracker (datatracker.ietf.org)",
        domain: "datatracker.ietf.org",
        language: "en",
        retrievedAt: nowIso,
        factText,
        numericValue: Number.isFinite(revNum) ? revNum : revHistory.length,
        unit: "revision",
        asOfDate,
        priorValue: prevState?.lastNumericValue,
        delta: recentRevs14d.length,
        direction,
        resolutionRelevance,
        whyNew,
        confidence: alreadyApproved ? 0.9 : recentRevs14d.length >= 2 ? 0.72 : 0.6,
        estimatedShiftPp: alreadyApproved ? 22 : recentRevs14d.length >= 2 ? 10.5 : 6.5,
        rawExcerpt: `${doc.name} rev=-${doc.rev} (${doc.time}), iesg_state="${iesgState}", total_revs=${revHistory.length}, revs_14d=${recentRevs14d.length}, AD=${adName}.`,
        stats: {
          currentRev: Number.isFinite(revNum) ? revNum : 0,
          totalRevisions: revHistory.length,
          revisionsLast14d: recentRevs14d.length,
          pages: doc.pages ?? 0,
          iesgState,
        },
        csvRows,
      },
    ];
  },
};
