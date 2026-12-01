import type { CompetitionMarket, MultilingualQuery, SupportedLanguage } from "../types.js";

const REGISTRY_CATALOG: Record<SupportedLanguage, { label: string; domains: string[] }> = {
  en: {
    label: "Global & English Official Registries",
    domains: ["sec.gov", "federalregister.gov", "bis.org", "opec.org", "eur-lex.europa.eu", "github.com"],
  },
  ar: {
    label: "Arabic Official Bulletins & Central Banks (MENA/GCC)",
    domains: ["centralbank.ae", "sama.gov.sa", "moenergy.gov.sa", "wam.ae", "spa.gov.sa", "u.ae"],
  },
  fr: {
    label: "French Official Gazettes & Regulators (FR/EU)",
    domains: ["legifrance.gouv.fr", "cnil.fr", "insee.fr", "banque-france.fr", "amf-france.org", "europa.eu"],
  },
  es: {
    label: "Spanish Official Gazettes & Statistics Bureaus (ES/LatAm)",
    domains: ["boe.es", "ine.es", "bde.es", "banxico.org.mx", "cnmv.es", "omie.es"],
  },
};

const CONCEPT_TRANSLATIONS: Array<{
  pattern: RegExp;
  en: string;
  ar: string;
  fr: string;
  es: string;
}> = [
  {
    pattern: /\b(cpi|inflation|ipc|consumer price)\b/i,
    en: "CPI inflation official statistical bulletin release",
    ar: "التضخم الرقم القياسي لأسعار المستهلك النشرة الرسمية",
    fr: "indice des prix à la consommation IPC publication officielle",
    es: "IPC indicador adelantado inflación boletín oficial INE",
  },
  {
    pattern: /\b(central bank|rate cut|monetary|banxico|ecb|fed|cbuae|sama)\b/i,
    en: "central bank monetary policy minutes regulatory decision",
    ar: "المصرف المركزي قرار السياسة النقدية ترخيص رسمي",
    fr: "banque centrale décision politique monétaire communiqué officiel",
    es: "banco central minuta política monetaria comunicado oficial",
  },
  {
    pattern: /\b(ai|cnil|gpai|audit|regulation|act)\b/i,
    en: "AI regulation binding guidance deliberation official register",
    ar: "تنظيم الذكاء الاصطناعي لائحة رسمية قرار تنظيمي",
    fr: "délibération CNIL référentiel audit IA haut risque Légifrance",
    es: "reglamento inteligencia artificial guía vinculante boletín oficial",
  },
  {
    pattern: /\b(opec|oil|crude|energy|quota|output|barrel)\b/i,
    en: "OPEC+ JMMC production quota official energy ministry communiqué",
    ar: "أوبك بلس وزارة الطاقة بيان رسمي حصة الإنتاج النفطي",
    fr: "OPEP+ communiqué officiel quota production énergie",
    es: "OPEP+ comunicado oficial cuota producción petróleo energía",
  },
  {
    pattern: /\b(stablecoin|token|crypto|bitcoin|btc|aed|payment)\b/i,
    en: "payment token license registry virtual asset regulator notice",
    ar: "ترخيص عملة مستقرة رمز دفع المصرف المركزي الإماراتي سجل مرخص",
    fr: "registre prestataire actifs numériques jeton paiement régulateur",
    es: "registro emisor token pago criptoactivo regulador financiero",
  },
];

function extractKeywords(question: string): string {
  const stop = new Set([
    "will", "before", "after", "above", "below", "that", "this", "with", "from",
    "into", "does", "have", "been", "more", "than", "their", "2026", "2027",
    "show", "least", "higher", "lower", "report", "results", "per", "for", "the",
    "and", "its", "preliminary", "annual", "rate", "strictly",
  ]);
  const words = question
    .replace(/[?!.,()"'’“”≥≤%]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()) && !/^\d+$/.test(w));
  return words.slice(0, 5).join(" ");
}

/**
 * Generates targeted primary-source discovery queries across EN, AR, FR, and ES
 * tailored to a Delphi competition market's question, category, and official dataSources.
 */
export function buildMultilingualQueryPlan(market: CompetitionMarket): MultilingualQuery[] {
  const core = extractKeywords(market.question);
  const fullText = `${market.question} ${market.resolutionCriteria}`;
  const matchedConcepts = CONCEPT_TRANSLATIONS.filter((c) => c.pattern.test(fullText));

  const languages: SupportedLanguage[] = ["ar", "fr", "es", "en"];
  const prioritySet = new Set(market.priorityLanguages ?? []);

  // Auto-infer native language hints from market question when competition JSON omits priorityLanguages
  if (/\b(france|french|cnil|plfss|assemblée|macron|barnier|bayrou|swiss|switzerland|canada|quebec|québec)\b/i.test(fullText)) {
    prioritySet.add("fr");
  }
  if (/\b(spain|spanish|vox|madrid|ine|banxico|mexico|méxico|argentina|chile|colombia)\b/i.test(fullText)) {
    prioritySet.add("es");
  }
  if (/\b(uae|saudi|opec|arab|qatar|egypt|dubai|riyadh|mena|gcc)\b/i.test(fullText)) {
    prioritySet.add("ar");
  }

  // Sort priority languages first so region-native primary records are mined ahead of EN aggregators
  languages.sort((a, b) => {
    const aPri = prioritySet.has(a) ? 0 : 1;
    const bPri = prioritySet.has(b) ? 0 : 1;
    return aPri - bPri;
  });

  return languages.map((lang) => {
    const conceptTerms = matchedConcepts.map((c) => c[lang]).slice(0, 1).join(" ");
    const registry = REGISTRY_CATALOG[lang];
    const query = conceptTerms ? `${core} ${conceptTerms.split(" ").slice(0, 3).join(" ")}` : core;
    const rationale =
      lang === "en"
        ? "Cross-check canonical English primary record & baseline forecaster coverage."
        : `Mine ${lang.toUpperCase()} primary institutional records (${registry.label}) before English-only bots translate or index them.`;

    return {
      language: lang,
      query: query.trim(),
      targetRegistries: registry.domains,
      rationale,
    };
  });
}
