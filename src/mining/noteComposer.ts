import type { AttachmentPayload, CompetitionMarket, DiscoveredSource } from "../types.js";

const MAX_NOTE_CHARS = 8000;

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function buildCsvAttachment(source: DiscoveredSource): AttachmentPayload | null {
  if (!source.calculationWorking || source.calculationWorking.csvRows.length === 0) {
    return null;
  }
  const csvBody = source.calculationWorking.csvRows
    .map((row) => row.map((c) => escapeCsvCell(String(c))).join(","))
    .join("\n");
  const slug = source.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 24);
  const filename = `${slug}-${source.language}-working.csv`;
  const sizeBytes = Buffer.byteLength(csvBody, "utf8");
  return {
    filename,
    contentType: "text/csv",
    content: csvBody,
    sizeBytes,
  };
}

export function buildExcerptTxtAttachment(
  market: CompetitionMarket,
  source: DiscoveredSource,
): AttachmentPayload {
  const lines = [
    `PRIMARY SOURCE VERIFICATION EXCERPT (${source.language.toUpperCase()})`,
    `Market: ${market.question}`,
    `Market Address: ${market.address}`,
    `Canonical URL: ${source.url}`,
    `Publisher: ${source.publisher} (${source.domain})`,
    `Published Date: ${source.publishedAt}`,
    `Retrieved At (UTC): ${source.retrievedAt}`,
    "",
    "ORIGINAL EXCERPT:",
    source.excerpt,
    "",
    "ENGLISH SUMMARY:",
    source.englishSummary,
  ];
  const content = lines.join("\n");
  const slug = source.domain.replace(/[^a-z0-9]+/gi, "-").slice(0, 24);
  return {
    filename: `${slug}-${source.language}-excerpt.txt`,
    contentType: "text/plain",
    content,
    sizeBytes: Buffer.byteLength(content, "utf8"),
  };
}

/**
 * Composes a Gensyn-optimal 4-part structured evidence note following `reference/evidence.md`:
 *   1. Dated Fact (key number/state upfront, since the judge reads the start first)
 *   2. Primary Source (publisher, language, publication date, retrieval timestamp, canonical URL)
 *   3. Resolution Criteria Bearing (exact tie to criteria, factual & neutral — zero judge steering!)
 *   4. Reproducible Working (inputs + formula + result, if calculation exists)
 *
 * Also builds a strictly compliant <=3-item bundle:
 *   1 note + 1 primary link + up to 1 companion attachment (CSV working or TXT excerpt) = max 3 items!
 */
export function composeEvidenceBundle(
  market: CompetitionMarket,
  source: DiscoveredSource,
): {
  note: string;
  links: string[];
  attachments: AttachmentPayload[];
} {
  const sections: string[] = [];

  // 1. The Fact (upfront)
  sections.push(`Fact (${source.publishedAt}): ${source.keyMetricOrFact}`);

  // 2. Primary Source + Bilingual Provenance
  const langLabel =
    source.language === "ar"
      ? "Arabic"
      : source.language === "fr"
        ? "French"
        : source.language === "es"
          ? "Spanish"
          : "English";

  const sourceLine = source.originalTitle
    ? `Source: ${source.publisher} (${langLabel} primary record "${source.originalTitle}"), published ${source.publishedAt}, retrieved ${source.retrievedAt.slice(0, 16)}Z. Canonical URL: ${source.url}.`
    : `Source: ${source.publisher} (${langLabel} record "${source.title}"), published ${source.publishedAt}, retrieved ${source.retrievedAt.slice(0, 16)}Z. Canonical URL: ${source.url}.`;
  sections.push(sourceLine);

  if (source.language !== "en") {
    sections.push(`Primary Excerpt (${source.language.toUpperCase()}): "${source.excerpt}"`);
    sections.push(`Translation Summary: ${source.englishSummary}`);
  } else {
    sections.push(`Key Excerpt: "${source.excerpt}"`);
  }

  // 3. Why It Matters for the Market's Resolution Criteria (strictly factual, no judge directives)
  const directionPhrase =
    source.direction === "yes"
      ? "provides verifiable evidence bearing toward the YES threshold defined in the resolution criteria"
      : source.direction === "no"
        ? "provides verifiable evidence bearing toward the NO outcome defined in the resolution criteria"
        : "bears directly on the primary-source condition in the resolution criteria";
  sections.push(
    `Resolution Criteria Relevance: This primary record ${directionPhrase}: "${market.resolutionCriteria.slice(0, 260)}".`,
  );

  // 4. Reproducible Arithmetic / Working
  const attachments: AttachmentPayload[] = [];
  if (source.calculationWorking) {
    const inputsStr = Object.entries(source.calculationWorking.inputs)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    sections.push(
      `Working: Formula: ${source.calculationWorking.formula}. Inputs: ${inputsStr}. Result: ${source.calculationWorking.result}. Supporting table attached as CSV.`,
    );
    const csv = buildCsvAttachment(source);
    if (csv) attachments.push(csv);
  } else if (source.judgeFetchRisk === "high") {
    attachments.push(buildExcerptTxtAttachment(market, source));
    sections.push(
      `Verification Attachment: Because ${source.domain} may restrict automated HTTP fetchers, the timestamped primary-source excerpt is attached as a plain-text file alongside the canonical link.`,
    );
  }

  const note = sections.join("\n\n").slice(0, MAX_NOTE_CHARS);
  const links = [source.url];

  // Enforce strict 3-item Delphi bundle budget: 1 (note) + 1 (link) + max 1 (attachment) <= 3
  return {
    note,
    links,
    attachments: attachments.slice(0, 1),
  };
}
