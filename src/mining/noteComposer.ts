import type { AttachmentPayload, CompetitionMarket, DiscoveredSource } from "../types.js";

const MAX_NOTE_CHARS = 8000;

export const BANNED_NOTE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "internal debug key (forceReview*)", regex: /\bforceReview\w*\b/i },
  {
    label: "internal control/model key",
    regex:
      /\b(?:freshLeadingIndicator|autoSubmit\w*|gatekeeperVerdict|shadowJudge\w*|priorityScore|expectedNats|derived(?:Yes|No)Pct|market(?:Yes|No)Pct|directionRobust\w*)\s*=/i,
  },
  {
    label: "probability steering (yields P / P(YES|NO)=)",
    regex: /\byields\s+P\s*\(|\bP\s*\(\s*(?:YES|NO)\s*\)\s*=/i,
  },
  {
    label: "direction steering (Result: YES/NO)",
    regex: /\bResult:\s*(?:YES|NO)\b|\b(?:YES|NO)\s*\(\s*confidence\b/i,
  },
  { label: "model confidence steering", regex: /\bconfidence\s*:?\s*\d+(?:\.\d+)?\s*%/i },
  { label: "estimated shift steering", regex: /\best(?:imated)?\s+shift\b/i },
  { label: "market-odds comparison steering", regex: /\bvs\.?\s+market\s+\d+(?:\.\d+)?\s*%?/i },
];

const INTERNAL_INPUT_KEY_REGEX =
  /^(?:forceReview\w*|freshLeadingIndicator|autoSubmit\w*|gatekeeper\w*|shadow\w*|crowd\w*|priorityScore|expectedNats|derived(?:Yes|No)Pct|market(?:Yes|No)Pct|directionRobust\w*|debug\w*|internal\w*)$/i;

/**
 * Verifies an outgoing evidence note contains zero internal debug/control keys
 * and zero probability/direction-steering phrases.
 */
export function assertNeutralEvidenceNote(note: string): {
  safe: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  for (const rule of BANNED_NOTE_PATTERNS) {
    if (rule.regex.test(note)) {
      violations.push(rule.label);
    }
  }
  return { safe: violations.length === 0, violations };
}

/**
 * Strips internal debug/control fields and probability/direction steering from text
 * so only neutral, factual primary-source evidence remains.
 */
export function sanitizeEvidenceNoteText(raw: string): string {
  return raw
    .replace(/\bforceReviewReason\s*=\s*[^.\n]+(?:\.|$)/gi, " ")
    .replace(
      /\b(?:forceReview\w*|freshLeadingIndicator|autoSubmit\w*|gatekeeperVerdict|shadowJudge\w*|priorityScore|expectedNats|derived(?:Yes|No)Pct|market(?:Yes|No)Pct|directionRobust\w*)\s*=\s*[^\s,;)]+(?:,\s*)?/gi,
      " ",
    )
    .replace(/\bforceReview\w*\b/gi, " ")
    .replace(/\byields\s+P\s*\((?:[^()]|\([^()]*\))*\)\s*=\s*\d+(?:\.\d+)?\s*%?(?:\s*vs\.?\s*market\s*\d+(?:\.\d+)?\s*%?(?:\s*\((?:[^()]|\([^()]*\))*\))?)?/gi, " ")
    .replace(/\bP\s*\(\s*(?:YES|NO)\s*\)\s*=\s*\d+(?:\.\d+)?\s*%?/gi, " ")
    .replace(/\bResult:\s*(?:YES|NO)\b(?:\s*\([^)]*\))?(?:\s*[—-]\s*)?/gi, " ")
    .replace(/\b(?:YES|NO)\s*\(\s*confidence\s+\d+(?:\.\d+)?\s*%[^)]*\)\s*(?:[—-]\s*)?/gi, " ")
    .replace(/\bconfidence\s*:?\s*\d+(?:\.\d+)?\s*%/gi, " ")
    .replace(/\best(?:imated)?\s+shift(?:\s*:?\s*[+-]?\d+(?:\.\d+)?\s*(?:pp|percentage\s+points)?)?/gi, " ")
    .replace(/\bvs\.?\s+market\s+\d+(?:\.\d+)?\s*%?(?:\s*\([^)]*\))?/gi, " ")
    .replace(/\bbearing toward the (?:YES threshold|NO outcome)\b/gi, "relevant to")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/\.{2,}/g, ".")
    .trim();
}

function escapeCsvCell(value: string): string {
  let safe = value;
  const startsFormula =
    /^[=+@\t\r]/.test(safe) || (safe.startsWith("-") && !/^-\d+(?:\.\d+)?$/.test(safe.trim()));
  if (startsFormula) {
    safe = `'${safe}`;
  }
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvAttachment(source: DiscoveredSource): AttachmentPayload | null {
  if (!source.calculationWorking || source.calculationWorking.csvRows.length === 0) {
    return null;
  }
  const csvBody = source.calculationWorking.csvRows
    .map((row) =>
      row
        .map((c) => {
          const rawCell = String(c);
          const cleaned = /^-?\d+(?:\.\d+)?$/.test(rawCell.trim())
            ? rawCell
            : sanitizeEvidenceNoteText(rawCell);
          return escapeCsvCell(cleaned);
        })
        .join(","),
    )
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
    sanitizeEvidenceNoteText(source.excerpt),
    "",
    "ENGLISH SUMMARY:",
    sanitizeEvidenceNoteText(source.englishSummary),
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

  // 1. Neutral Dated Primary-Source Fact: [Source] ([UTC/Date]): [Exact observed metric/event].
  const cleanFact = sanitizeEvidenceNoteText(source.keyMetricOrFact);
  sections.push(`${source.publisher} (${source.publishedAt}): ${cleanFact}`);

  // 2. Primary Source + Bilingual Provenance
  const langLabel =
    source.language === "ar"
      ? "Arabic"
      : source.language === "fr"
        ? "French"
        : source.language === "es"
          ? "Spanish"
          : "English";

  const cleanTitle = sanitizeEvidenceNoteText(source.originalTitle ?? source.title);
  const sourceLine = source.originalTitle
    ? `Source: ${source.publisher} (${langLabel} primary record "${cleanTitle}"), published ${source.publishedAt}, retrieved ${source.retrievedAt.slice(0, 16)}Z. Canonical URL: ${source.url}.`
    : `Source: ${source.publisher} (${langLabel} record "${cleanTitle}"), published ${source.publishedAt}, retrieved ${source.retrievedAt.slice(0, 16)}Z. Canonical URL: ${source.url}.`;
  sections.push(sourceLine);

  const cleanExcerpt = sanitizeEvidenceNoteText(source.excerpt);
  const cleanSummary = sanitizeEvidenceNoteText(source.englishSummary);
  if (source.language !== "en") {
    sections.push(`Primary Excerpt (${source.language.toUpperCase()}): "${cleanExcerpt}"`);
    sections.push(`Translation Summary: ${cleanSummary}`);
  } else {
    sections.push(`Key Excerpt: "${cleanExcerpt}"`);
  }

  // 3. Neutral Resolution Criteria Reference (zero direction/probability steering)
  const cleanCriteria = sanitizeEvidenceNoteText(market.resolutionCriteria.slice(0, 260));
  sections.push(`Resolution Criteria Reference: "${cleanCriteria}".`);

  // 4. Reproducible Arithmetic / Working (debug/steering keys stripped)
  const attachments: AttachmentPayload[] = [];
  if (source.calculationWorking) {
    const cleanInputs = Object.entries(source.calculationWorking.inputs)
      .filter(([k]) => !INTERNAL_INPUT_KEY_REGEX.test(k))
      .map(([k, v]) => `${k}=${sanitizeEvidenceNoteText(String(v))}`)
      .join(", ");
    const cleanFormula = sanitizeEvidenceNoteText(source.calculationWorking.formula);
    const cleanResult = sanitizeEvidenceNoteText(source.calculationWorking.result);
    const workingParts = [`Supporting Data: ${cleanFormula}.`];
    if (cleanInputs) workingParts.push(`Observed Inputs: ${cleanInputs}.`);
    if (cleanResult) workingParts.push(`Observed Summary: ${cleanResult}.`);
    workingParts.push("Supporting table attached as CSV.");
    sections.push(workingParts.join(" "));

    const csv = buildCsvAttachment(source);
    if (csv) attachments.push(csv);
  } else if (source.judgeFetchRisk === "high") {
    attachments.push(buildExcerptTxtAttachment(market, source));
    sections.push(
      `Verification Attachment: Because ${source.domain} may restrict automated HTTP fetchers, the timestamped primary-source excerpt is attached as a plain-text file alongside the canonical link.`,
    );
  }

  let note = sections.join("\n\n").slice(0, MAX_NOTE_CHARS);
  if (!assertNeutralEvidenceNote(note).safe) {
    note = sanitizeEvidenceNoteText(note).slice(0, MAX_NOTE_CHARS);
    const recheck = assertNeutralEvidenceNote(note);
    if (!recheck.safe) {
      throw new Error(
        `Evidence note failed post-sanitization neutrality assertion: ${recheck.violations.join(" | ")}`,
      );
    }
  }
  const links = [source.url];

  // Enforce strict 3-item Delphi bundle budget: 1 (note) + 1 (link) + max 1 (attachment) <= 3
  return {
    note,
    links,
    attachments: attachments.slice(0, 1),
  };
}
