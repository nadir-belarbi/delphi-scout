import type { CompetitionMarket } from "../types.js";
import { sha1Short, type AdapterRunContext, type EvidenceCard, type PrimaryAdapter } from "./types.js";

function parseSemver(raw: string): [number, number, number] | null {
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : Number(((s[mid - 1]! + s[mid]!) / 2).toFixed(2));
}

export function extractGithubRepo(text: string): { owner: string; repo: string } | null {
  const urlMatch = text.match(/github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)/);
  if (urlMatch) {
    return { owner: urlMatch[1]!, repo: urlMatch[2]!.replace(/\.git$/, "") };
  }
  const slugMatch = text.match(/\b([a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+)\s+publish\s+a\s+GitHub\s+release/i);
  if (slugMatch) {
    const [owner, repo] = slugMatch[1]!.split("/");
    if (owner && repo) return { owner, repo };
  }
  return null;
}

export const softwareReleasesAdapter: PrimaryAdapter = {
  id: "software-releases",
  name: "GitHub / Node.js / Go Official Release Cadence API",
  archetype: "software_release",
  endpoint: "https://api.github.com/repos/<owner>/<repo>/releases | nodejs.org/dist/index.json | go.dev/dl/?mode=json",
  lastVerified: "2026-11-28",

  matches(market: CompetitionMarket): boolean {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`.toLowerCase();
    return (
      text.includes("nodejs.org/dist/index.json") ||
      text.includes("go.dev/doc/devel/release") ||
      extractGithubRepo(`${market.question} ${(market.dataSources ?? []).join(" ")}`) !== null
    );
  },

  async fetchEvidence(market: CompetitionMarket, ctx: AdapterRunContext): Promise<EvidenceCard[]> {
    const text = `${market.question} ${(market.dataSources ?? []).join(" ")}`;
    const targetVer = parseSemver(market.question);
    const nowIso = new Date(ctx.nowMs).toISOString();
    const rawCloseMs = market.closeAt ? Date.parse(market.closeAt) : Number.NaN;
    const rawCutoffMs = Date.parse(market.evidenceCutoffAt);
    const deadlineMs = Number.isFinite(rawCloseMs)
      ? rawCloseMs
      : Number.isFinite(rawCutoffMs)
        ? rawCutoffMs + 24 * 3600_000
        : ctx.nowMs + 7 * 24 * 3600_000;
    const daysToDeadline = Math.max(0.1, (deadlineMs - ctx.nowMs) / (24 * 3600_000));

    // 1. Node.js official dist/index.json
    if (/nodejs\.org\/dist\/index\.json/i.test(text) && targetVer) {
      const url = "https://nodejs.org/dist/index.json";
      const res = await ctx
        .fetchFn(url, { headers: { "User-Agent": "TriLingualEvidenceScout/1.0" }, signal: AbortSignal.timeout(10_000) })
        .catch(() => null);
      if (!res || !res.ok) {
        ctx.logFriction({ adapterId: this.id, marketAddress: market.address, endpoint: url, status: res?.status ?? 0, reason: "nodejs.org dist/index.json failed" });
        return [];
      }
      const releases = (await res.json()) as Array<{ version: string; date: string }>;
      const sameMajor = releases
        .map((r) => ({ ...r, semver: parseSemver(r.version) }))
        .filter((r): r is { version: string; date: string; semver: [number, number, number] } =>
          r.semver !== null && r.semver[0] === targetVer[0] && !r.version.includes("-"),
        )
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

      if (sameMajor.length === 0) return [];
      const latest = sameMajor[0]!;
      const alreadyShipped = compareSemver(latest.semver, targetVer) >= 0;
      const gaps: number[] = [];
      for (let i = 0; i < Math.min(8, sameMajor.length - 1); i += 1) {
        const dt = (Date.parse(sameMajor[i]!.date) - Date.parse(sameMajor[i + 1]!.date)) / (24 * 3600_000);
        if (Number.isFinite(dt) && dt > 0) gaps.push(Number(dt.toFixed(1)));
      }
      const medianCadenceDays = median(gaps);
      const daysSinceLast = Number(((ctx.nowMs - Date.parse(latest.date)) / (24 * 3600_000)).toFixed(1));
      const releasesNeeded = Math.max(0, (targetVer[1] - latest.semver[1]) || (targetVer[2] - latest.semver[2]));
      const expectedDaysNeeded = Number((Math.max(0, medianCadenceDays - daysSinceLast) + Math.max(0, releasesNeeded - 1) * medianCadenceDays).toFixed(1));
      const direction: EvidenceCard["direction"] = alreadyShipped ? "YES" : expectedDaysNeeded <= daysToDeadline ? "YES" : "NO";

      const csvRows: string[][] = [
        ["version", "release_date", "days_since_prev"],
        ...sameMajor.slice(0, 8).map((r, i) => [r.version, r.date, gaps[i] !== undefined ? String(gaps[i]) : ""]),
      ];
      const targetStr = `v${targetVer.join(".")}`;
      return [
        {
          marketId: market.address,
          sourceId: `adapter-${this.id}-node-${sha1Short(`${latest.version}-${latest.date}`)}`,
          adapterId: this.id,
          archetype: "software_release",
          sourceUrl: url,
          publisher: "Node.js Official Release Index (nodejs.org)",
          domain: "nodejs.org",
          language: "en",
          retrievedAt: nowIso,
          factText:
            `Official nodejs.org/dist/index.json lists ${latest.version} (${latest.date}) as the latest v${targetVer[0]}.x release (${daysSinceLast} days ago). ` +
            (alreadyShipped
              ? `Target ${targetStr} is ALREADY listed.`
              : `Across the last ${gaps.length} v${targetVer[0]}.x releases, median release cadence is ${medianCadenceDays} days; with ${daysToDeadline.toFixed(1)} days remaining before deadline, projected next release wait is ${expectedDaysNeeded} days (${direction} lean).`),
          numericValue: medianCadenceDays,
          unit: "days",
          thresholdValue: Number(daysToDeadline.toFixed(1)),
          asOfDate: latest.date,
          delta: Number((daysToDeadline - expectedDaysNeeded).toFixed(1)),
          direction,
          resolutionRelevance: `Directly queries nodejs.org/dist/index.json (the exact resolution source) to measure latest v${targetVer[0]}.x release (${latest.version}) and empirical cadence (${medianCadenceDays}d) against ${targetStr} before resolution.`,
          whyNew: `Verified live release ledger shows ${latest.version} shipped ${daysSinceLast}d ago vs ${medianCadenceDays}d median v${targetVer[0]}.x cadence (${daysToDeadline.toFixed(1)}d left in window).`,
          confidence: alreadyShipped ? 0.98 : 0.72,
          estimatedShiftPp: alreadyShipped ? 25 : 9.5,
          rawExcerpt: `Node.js latest v${targetVer[0]}.x=${latest.version} (${latest.date}); median cadence=${medianCadenceDays}d; daysSinceLast=${daysSinceLast}d; daysToDeadline=${daysToDeadline.toFixed(1)}d.`,
          stats: {
            latestVersion: latest.version,
            daysSinceLast,
            medianCadenceDays,
            daysToDeadline: Number(daysToDeadline.toFixed(1)),
            expectedDaysNeeded,
          },
          csvRows,
        },
      ];
    }

    // 2. Go official releases + GitHub golang/go milestone
    if (/go\.dev\/doc\/devel\/release/i.test(text) && targetVer) {
      const goUrl = "https://go.dev/dl/?mode=json&include=all";
      const msUrl = "https://api.github.com/repos/golang/go/milestones?state=open&per_page=20";
      const headers: Record<string, string> = {
        "User-Agent": "TriLingualEvidenceScout/1.0",
        Accept: "application/json",
      };
      const ghToken = process.env.GITHUB_TOKEN?.trim();
      const msHeaders: Record<string, string> = {
        ...headers,
        ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
      };
      const [goRes, msRes] = await Promise.all([
        ctx.fetchFn(goUrl, { headers, signal: AbortSignal.timeout(10_000) }).catch(() => null),
        ctx.fetchFn(msUrl, { headers: msHeaders, signal: AbortSignal.timeout(10_000) }).catch(() => null),
      ]);
      if (!goRes || !goRes.ok) {
        ctx.logFriction({ adapterId: this.id, marketAddress: market.address, endpoint: goUrl, status: goRes?.status ?? 0, reason: "go.dev/dl JSON failed" });
        return [];
      }
      const goList = (await goRes.json()) as Array<{ version: string; stable: boolean }>;
      const targetStr = `go${targetVer.join(".")}`;
      const alreadyShipped = goList.some((g) => g.version === targetStr && g.stable);
      const latestStable = goList.find((g) => g.stable)?.version ?? "unknown";

      const milestones = msRes && msRes.ok
        ? ((await msRes.json()) as Array<{ title: string; open_issues: number; closed_issues: number; due_on: string | null; updated_at: string; html_url: string }>)
        : [];
      const targetMs = milestones.find((m) => m.title.toLowerCase() === `go${targetVer.join(".")}`);
      if (!alreadyShipped && !targetMs) {
        return [];
      }
      const openIssues = targetMs?.open_issues ?? 0;
      const closedIssues = targetMs?.closed_issues ?? 0;
      const asOfDate = (targetMs?.updated_at ?? nowIso).slice(0, 10);
      const direction: EvidenceCard["direction"] = alreadyShipped
        ? "YES"
        : openIssues >= 0 && openIssues <= 3
          ? "YES"
          : openIssues > 12
            ? "NO"
            : "NEUTRAL";

      const csvRows: string[][] = [
        ["metric", "value", "source"],
        ["latest_stable_go", latestStable, "go.dev/dl/?mode=json"],
        ["target_version", targetStr, "delphi_criteria"],
        ["already_listed", String(alreadyShipped), "go.dev/dl/?mode=json"],
        ...(targetMs
          ? [
              ["milestone_title", targetMs.title, "api.github.com/repos/golang/go/milestones"],
              ["milestone_open_issues", String(openIssues), "github_milestone"],
              ["milestone_closed_issues", String(closedIssues), "github_milestone"],
              ["milestone_due_on", targetMs.due_on ?? "none", "github_milestone"],
            ]
          : []),
      ];

      return [
        {
          marketId: market.address,
          sourceId: `adapter-${this.id}-go-${sha1Short(`${latestStable}-${openIssues}-${asOfDate}`)}`,
          adapterId: this.id,
          archetype: "software_release",
          sourceUrl: targetMs?.html_url ?? goUrl,
          publisher: "Go Official Release Feed & golang/go GitHub Milestone",
          domain: targetMs ? "github.com" : "go.dev",
          language: "en",
          retrievedAt: nowIso,
          factText:
            `Official go.dev release JSON lists ${latestStable} as current stable (${targetStr} listed: ${alreadyShipped}). ` +
            (targetMs
              ? `The official golang/go "${targetMs.title}" GitHub milestone has ${openIssues} open blocker issue(s) and ${closedIssues} closed issue(s) (updated ${asOfDate}, due ${targetMs.due_on ?? "unset"}) with ${daysToDeadline.toFixed(1)} days remaining.`
              : `No open ${targetStr} milestone blockers found; ${daysToDeadline.toFixed(1)} days remain before deadline.`),
          numericValue: openIssues >= 0 ? openIssues : 0,
          unit: "open_issues",
          asOfDate,
          delta: closedIssues,
          direction,
          resolutionRelevance: `Combines the official go.dev release catalog (${latestStable}) with the live golang/go ${targetStr} milestone progress (${openIssues} open / ${closedIssues} closed issues) bearing directly on whether ${targetStr} ships before cutoff.`,
          whyNew: `Live golang/go ${targetStr} milestone snapshot (${asOfDate}): ${openIssues} open issues vs ${closedIssues} closed issues ahead of Dec 8 release window.`,
          confidence: alreadyShipped ? 0.98 : targetMs ? 0.76 : 0.62,
          estimatedShiftPp: alreadyShipped ? 24 : targetMs ? 11.5 : 6.5,
          rawExcerpt: `go.dev latest=${latestStable}; milestone ${targetStr}: open=${openIssues}, closed=${closedIssues}, updated=${asOfDate}.`,
          stats: {
            latestStable,
            openIssues,
            closedIssues,
            daysToDeadline: Number(daysToDeadline.toFixed(1)),
          },
          csvRows,
        },
      ];
    }

    // 3. Generic GitHub Releases (e.g. oven-sh/bun)
    const gh = extractGithubRepo(text);
    if (!gh) return [];

    const relUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/releases?per_page=10`;
    const ghToken = process.env.GITHUB_TOKEN?.trim();
    const baseGhHeaders: Record<string, string> = {
      "User-Agent": "TriLingualEvidenceScout/1.0",
      Accept: "application/vnd.github+json",
      ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
    };
    const headers: Record<string, string> = { ...baseGhHeaders };
    const prevState = ctx.stateStore.get(this.id, market.address);
    if (!ctx.skipConditionalEtag && prevState?.etag) headers["If-None-Match"] = prevState.etag;

    const relRes = await ctx
      .fetchFn(relUrl, { headers, signal: AbortSignal.timeout(10_000) })
      .catch(() => null);
    if (!relRes || relRes.status === 304) return [];
    if (!relRes.ok) {
      ctx.logFriction({ adapterId: this.id, marketAddress: market.address, endpoint: relUrl, status: relRes.status, reason: `GitHub releases returned HTTP ${relRes.status}` });
      return [];
    }

    const releases = (await relRes.json()) as Array<{
      tag_name: string;
      published_at: string;
      prerelease: boolean;
      draft: boolean;
      html_url: string;
    }>;
    const stable = releases
      .filter((r) => !r.draft && !r.prerelease && r.published_at)
      .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
    if (stable.length === 0) return [];

    const latest = stable[0]!;
    const latestVer = parseSemver(latest.tag_name);
    const alreadyShipped = Boolean(targetVer && latestVer && compareSemver(latestVer, targetVer) >= 0);

    const gaps: number[] = [];
    for (let i = 0; i < Math.min(8, stable.length - 1); i += 1) {
      const dt = (Date.parse(stable[i]!.published_at) - Date.parse(stable[i + 1]!.published_at)) / (24 * 3600_000);
      if (Number.isFinite(dt) && dt > 0) gaps.push(Number(dt.toFixed(1)));
    }
    const medianCadenceDays = median(gaps);
    const daysSinceLast = Number(((ctx.nowMs - Date.parse(latest.published_at)) / (24 * 3600_000)).toFixed(1));
    const expectedNextInDays = Number(Math.max(0, medianCadenceDays - daysSinceLast).toFixed(1));
    const hasPrerelease = releases.some((r) => r.prerelease && Date.parse(r.published_at) > Date.parse(latest.published_at));

    // Fetch commits-ahead since latest release tag as a live leading indicator (never rely on cadence alone!)
    let commitsAhead: number | null = null;
    const compareUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/compare/${encodeURIComponent(latest.tag_name)}...main`;
    const cmpRes = await ctx
      .fetchFn(compareUrl, { headers: baseGhHeaders, signal: AbortSignal.timeout(8_000) })
      .catch(() => null);
    if (cmpRes && cmpRes.ok) {
      try {
        const cj = (await cmpRes.json()) as { ahead_by?: number };
        if (typeof cj.ahead_by === "number" && Number.isFinite(cj.ahead_by)) {
          commitsAhead = cj.ahead_by;
        }
      } catch {
        commitsAhead = null;
      }
    }

    const direction: EvidenceCard["direction"] = alreadyShipped
      ? "YES"
      : expectedNextInDays <= daysToDeadline
        ? "YES"
        : "NO";

    // P0: Require an actual release candidate / prerelease / shipped tag — cadence stats alone MUST stay in REVIEW!
    const noReleaseCandidate = !alreadyShipped && !hasPrerelease;

    const asOfDate = latest.published_at.slice(0, 10);
    const csvRows: string[][] = [
      ["tag_name", "published_at_utc", "days_since_prev_release", "leading_signal"],
      ...stable.slice(0, 9).map((r, i) => [
        r.tag_name,
        r.published_at,
        gaps[i] !== undefined ? String(gaps[i]) : "",
        i === 0 ? `prerelease=${hasPrerelease}; commits_ahead_main=${commitsAhead ?? "n/a"}` : "",
      ]),
    ];

    ctx.stateStore.set({
      adapterId: this.id,
      marketAddress: market.address,
      etag: relRes.headers.get("etag") ?? undefined,
      payloadHash: sha1Short(`${latest.tag_name}-${latest.published_at}-${hasPrerelease}-${commitsAhead ?? 0}`),
      lastNumericValue: daysSinceLast,
      lastAsOfDate: asOfDate,
      updatedAt: nowIso,
    });

    return [
      {
        marketId: market.address,
        sourceId: `adapter-${this.id}-${gh.owner}-${gh.repo}-${sha1Short(`${latest.tag_name}-${asOfDate}-${hasPrerelease}`)}`,
        adapterId: this.id,
        archetype: "software_release",
        sourceUrl: latest.html_url || relUrl,
        publisher: `GitHub Releases (${gh.owner}/${gh.repo})`,
        domain: "github.com",
        language: "en",
        retrievedAt: nowIso,
        factText:
          `GitHub REST API for ${gh.owner}/${gh.repo} shows latest stable release ${latest.tag_name} published ${asOfDate} (${daysSinceLast} days ago` +
          `${commitsAhead !== null ? `, ${commitsAhead} commit(s) ahead on main` : ""}; newer prerelease/RC present: ${hasPrerelease}). ` +
          `Across the last ${gaps.length} releases, empirical median cadence is ${medianCadenceDays} days (expected next release in ~${expectedNextInDays} days vs ${daysToDeadline.toFixed(1)} days remaining to deadline).`,
        numericValue: medianCadenceDays,
        unit: "days",
        thresholdValue: Number(daysToDeadline.toFixed(1)),
        asOfDate,
        priorValue: daysSinceLast,
        delta: Number((daysToDeadline - expectedNextInDays).toFixed(1)),
        direction,
        resolutionRelevance: `Measures live ${gh.owner}/${gh.repo} release status, commits ahead on main (${commitsAhead ?? "n/a"}), prerelease/RC flag (${hasPrerelease}), and cadence against the ${daysToDeadline.toFixed(1)}-day window.`,
        whyNew: `Live ${gh.owner}/${gh.repo} release status (${latest.tag_name}, ${commitsAhead ?? "n/a"} commits ahead on main, prerelease=${hasPrerelease}) vs ${daysToDeadline.toFixed(1)}d remaining.`,
        confidence: alreadyShipped ? 0.98 : hasPrerelease ? 0.8 : 0.54,
        estimatedShiftPp: alreadyShipped ? 24 : hasPrerelease ? 12 : 4.5,
        rawExcerpt: `${gh.owner}/${gh.repo} latest=${latest.tag_name} (${asOfDate}); commitsAhead=${commitsAhead ?? "n/a"}; prerelease=${hasPrerelease}; medianCadence=${medianCadenceDays}d.`,
        stats: {
          latestTag: latest.tag_name,
          daysSinceLast,
          medianCadenceDays,
          expectedNextInDays,
          daysToDeadline: Number(daysToDeadline.toFixed(1)),
          sampleReleases: stable.length,
          hasPrerelease: String(hasPrerelease),
          ...(commitsAhead !== null ? { commitsAhead } : {}),
          ...(noReleaseCandidate
            ? {
                forceReview: 1,
                forceReviewReason: `No release candidate/prerelease/target tag detected for ${gh.owner}/${gh.repo}; cadence stats alone capped at REVIEW.`,
              }
            : {}),
        },
        csvRows,
      },
    ];
  },
};
