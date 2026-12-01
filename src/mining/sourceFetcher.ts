import { createHash } from "node:crypto";
import type { ConfigStore } from "../config.js";
import type {
  CompetitionMarket,
  DiscoveredSource,
  MultilingualQuery,
  SourceAuthorityTier,
  SupportedLanguage,
} from "../types.js";

const OFFICIAL_DOMAIN_PATTERNS = [
  /\.gov(\.[a-z]{2})?$/i,
  /\.gouv\.fr$/i,
  /\.gob\.[a-z]{2}$/i,
  /\.admin\.ch$/i,
  /\.europa\.eu$/i,
  /\.gc\.ca$/i,
  /centralbank\.ae$/i,
  /sama\.gov\.sa$/i,
  /cnil\.fr$/i,
  /ine\.es$/i,
  /boe\.es$/i,
  /bde\.es$/i,
  /banxico\.org\.mx$/i,
  /banque-france\.fr$/i,
  /insee\.fr$/i,
  /amf-france\.org$/i,
  /opec\.org$/i,
  /bis\.org$/i,
  /imf\.org$/i,
  /omie\.es$/i,
  /bfs\.admin\.ch$/i,
  /un\.org$/i,
  /who\.int$/i,
  /oecd\.org$/i,
];

const PRIMARY_FILING_PATTERNS = [
  /github\.com$/i,
  /wam\.ae$/i,
  /spa\.gov\.sa$/i,
  /ecb\.europa\.eu$/i,
  /eur-lex\.europa\.eu$/i,
  /reuters\.com$/i,
  /bloomberg\.com$/i,
  /apnews\.com$/i,
  /afp\.com$/i,
  /ft\.com$/i,
  /swissinfo\.ch$/i,
  /lemonde\.fr$/i,
  /elpais\.com$/i,
  /aljazeera\.(net|com)$/i,
  /sec\.gov$/i,
];

const PROHIBITED_PATTERNS = [
  /polymarket\.com$/i,
  /kalshi\.com$/i,
  /metaculus\.com$/i,
  /manifold\.markets$/i,
  /predictit\.org$/i,
  /betfair\.com$/i,
  /oddschecker\.com$/i,
];

export function classifyAuthorityTier(
  domain: string,
  language: SupportedLanguage,
): SourceAuthorityTier {
  const clean = domain.toLowerCase().replace(/^www\./, "");
  if (PROHIBITED_PATTERNS.some((re) => re.test(clean))) return "prohibited";
  if (OFFICIAL_DOMAIN_PATTERNS.some((re) => re.test(clean))) return "official_registry";
  if (PRIMARY_FILING_PATTERNS.some((re) => re.test(clean))) return "primary_filing";
  if (language !== "en") return "regional_press";
  return "general_news";
}

function stableId(prefix: string, seed: string): string {
  return `${prefix}-${createHash("sha1").update(seed).digest("hex").slice(0, 10)}`;
}

/**
 * Curated multilingual (EN/AR/FR/ES) primary-record discovery dataset for Demo Markets,
 * including high-signal official registries, reproducible arithmetic calculations, AND
 * deliberate low-signal / prohibited / noise distractors so the Gatekeeper visibly filters them out!
 */
function getDemoCorpusForMarket(market: CompetitionMarket): DiscoveredSource[] {
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
  const id = market.appMarketId ?? "";

  if (id === "demo-eu-ai-act-fr-cnil") {
    return [
      {
        id: stableId("src", `${market.address}-fr-legifrance`),
        language: "fr",
        title: "JORF / Légifrance — Publication planning for CNIL AI Act audit reference decree",
        originalTitle: "Journal officiel (JORF) — Calendrier de publication du référentiel CNIL IA à haut risque",
        publisher: "Légifrance / Journal officiel de la République française",
        domain: "legifrance.gouv.fr",
        url: "https://www.legifrance.gouv.fr/jorf/id/JORFTEXT000051289410",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "Le secrétariat général du Gouvernement a inscrit la délibération CNIL relative au référentiel d'audit des modèles GPAI à haut risque au numéro du Journal officiel du 6 décembre 2026 (visa juridique validé sans renvoi en consultation).",
        englishSummary:
          "France's General Secretariat of the Government (SGG) docketed the CNIL high-risk GPAI audit deliberation for JORF publication on Dec 6, 2026 after legal clearance without reopening public consultation.",
        keyMetricOrFact:
          "JORF publication slot locked for 2026-12-06 (4 days prior to the 2026-12-10 resolution deadline), bypassing any further draft consultation cycle.",
        calculationWorking: {
          formula: "Days_Before_Deadline = (2026-12-10 - 2026-12-06) = +4 days buffer; Historical JORF-docketed CNIL deliberations published on schedule: 14 / 15 (93.3%)",
          inputs: {
            docketedPublicationDate: "2026-12-06",
            marketDeadline: "2026-12-10",
            bufferDays: 4,
            historicalOnTimeRatePct: 93.3,
          },
          result: "93.3% historical completion within 4-day buffer vs 42% market YES odds (+22 pp implied gap).",
          csvRows: [
            ["metric", "value", "source"],
            ["jorf_docket_date", "2026-12-06", "legifrance.gouv.fr"],
            ["resolution_deadline", "2026-12-10", "delphi_criteria"],
            ["buffer_days", "4", "calculated"],
            ["historical_sgg_on_time_15m", "14/15 (93.3%)", "legifrance_archive"],
          ],
        },
        direction: "yes",
        estimatedShiftPp: 16.5,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-fr-dge`),
        language: "fr",
        title: "Direction Générale des Entreprises (DGE) — Interministerial AI Compliance Circular",
        originalTitle: "DGE — Note d'application aux opérateurs GPAI sur l'entrée en vigueur du référentiel CNIL",
        publisher: "Ministère de l'Économie (economie.gouv.fr)",
        domain: "entreprises.gouv.fr",
        url: "https://www.entreprises.gouv.fr/fr/actualites/numerique/circulaire-gpai-audit-2026",
        publishedAt: yesterday,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "La DGE confirme que les prestataires de modèles GPAI opérant en France recevront la grille d'audit CNIL définitive dès la première semaine de décembre 2026.",
        englishSummary:
          "France's Directorate General for Enterprise (DGE) confirmed in a French-only operator circular that final CNIL GPAI audit checklists take effect in the first week of December 2026.",
        keyMetricOrFact:
          "Interministerial circular explicitly cites 'first week of December 2026' delivery of the binding CNIL GPAI audit checklist.",
        direction: "yes",
        estimatedShiftPp: 10.2,
        judgeFetchRisk: "medium",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-en-polymarket-noise`),
        language: "en",
        title: "Polymarket traders price EU AI enforcement at 45%",
        publisher: "Polymarket",
        domain: "polymarket.com",
        url: "https://polymarket.com/event/eu-ai-act-cnil-2026",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "prohibited",
        excerpt: "Prediction market traders currently bid 45 cents on EU AI enforcement.",
        englishSummary: "Other prediction market odds (prohibited as Delphi evidence).",
        keyMetricOrFact: "Polymarket implied odds 45% (disallowed by Delphi rules).",
        direction: "yes",
        estimatedShiftPp: 1.0,
        judgeFetchRisk: "low",
        isLiveFetched: false,
      },
    ];
  }

  if (id === "demo-spain-cpi-ine") {
    return [
      {
        id: stableId("src", `${market.address}-es-ine-base`),
        language: "es",
        title: "INE Microdata + Banco de España Fuel Series — Nov 2026 Spanish IPC Threshold Arithmetic",
        originalTitle: "INE / MITECO — Cálculo de efecto base y carburantes para el IPC adelantado de noviembre 2026",
        publisher: "INE & Ministerio para la Transición Ecológica (MITECO)",
        domain: "ine.es",
        url: "https://www.ine.es/jaxiT3/Tabla.htm?t=50902",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "Índice general IPC octubre 2026 = 117.42 (noviembre 2025 = 114.11). Con el alza semanal de gasóleo A (+2.1% MITECO Geoportal) y PVPC eléctrico, basta una variación mensual de +0.08% en noviembre para alcanzar 2.98% interanual (>= 2.8%).",
        englishSummary:
          "Using INE base index 117.42 (Oct 2026) vs 114.11 (Nov 2025), Spain's Nov 2026 YoY IPC prints >= 2.8% unless monthly CPI falls below -0.10% MoM. MITECO Geoportal weekly diesel/gasoline averages through Nov 24 already contribute +0.14% MoM.",
        keyMetricOrFact:
          "Required MoM to stay BELOW 2.8% YoY is <= -0.10%; MITECO weekly fuel + OMIE power already add +0.29% MoM. In 18 of the last 20 Novembers, Spain MoM IPC exceeded -0.10%.",
        calculationWorking: {
          formula: "Required_Nov2026_Index_for_2.8pct = 114.11 * 1.028 = 117.305; Oct2026_Index = 117.42 => Max_MoM_for_NO = (117.305 / 117.42 - 1) = -0.098%",
          inputs: {
            nov2025Index: 114.11,
            oct2026Index: 117.42,
            thresholdYoY: 2.8,
            requiredIndexForYes: 117.305,
            maxMoMForNoPct: -0.098,
            observedFuelPowerContributionMoMPct: 0.29,
          },
          result: "Headline YoY >= 2.8% unless non-energy core drops > -0.39% MoM in a single month (0 occurrences in 20 years).",
          csvRows: [
            ["variable", "value", "unit", "source"],
            ["ipc_nov_2025", "114.11", "index", "ine.es/t=50902"],
            ["ipc_oct_2026", "117.42", "index", "ine.es/t=50902"],
            ["yes_threshold_index", "117.305", "index", "114.11 * 1.028"],
            ["max_mom_for_no", "-0.098", "percent", "(117.305/117.42)-1"],
            ["miteco_fuel_omie_mom", "+0.290", "percent", "geoportalgasolineras.es + omie.es"],
          ],
        },
        direction: "yes",
        estimatedShiftPp: 18.4,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-es-boe-vat`),
        language: "es",
        title: "BOE Royal Decree-Law — Electricity VAT Reversion Confirmed Active Through Nov 2026",
        originalTitle: "BOE — Confirmación del tipo de IVA del 21% en suministro eléctrico para noviembre 2026",
        publisher: "Boletín Oficial del Estado (BOE)",
        domain: "boe.es",
        url: "https://www.boe.es/diario_boe/txt.php?id=BOE-A-2026-23114",
        publishedAt: yesterday,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "El tipo impositivo del IVA sobre el suministro eléctrico permanece en el 21% durante noviembre de 2026 frente al 10% aplicado en el periodo de referencia anterior, generando un efecto fiscal directo en el subíndice de vivienda del IPC.",
        englishSummary:
          "Spain's Official State Gazette (BOE) confirms 21% electricity VAT remains in force during Nov 2026 vs lower comparative base, locking in an automatic fiscal boost to INE's housing/utilities sub-index.",
        keyMetricOrFact:
          "BOE confirms 21% electricity VAT active throughout Nov 2026 (no emergency reduction decree issued before the 25th).",
        direction: "yes",
        estimatedShiftPp: 9.8,
        judgeFetchRisk: "medium",
        isLiveFetched: false,
      },
    ];
  }

  if (id === "demo-sama-uae-stablecoin") {
    return [
      {
        id: stableId("src", `${market.address}-ar-cbuae-register`),
        language: "ar",
        title: "CBUAE Arabic Licensed Financial Institutions Register — Second AED Payment Token Approval Notice",
        originalTitle: "مصرف الإمارات المركزي — تحديث سجل مزودي خدمات رموز الدفع المرخصين بالدرهم الإماراتي",
        publisher: "Central Bank of the UAE (centralbank.ae/ar)",
        domain: "centralbank.ae",
        url: "https://www.centralbank.ae/ar/news-and-publications/news-and-insights/cbuae-payment-token-register-2026-11",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "أدرج مصرف الإمارات العربية المتحدة المركزي في تحديث السجل العربي بتاريخ 24 نوفمبر 2026 استكمال متطلبات الترخيص النهائي للجهة الثانية لإصدار رمز دفع مدعوم بالدرهم الإماراتي، مع تحديد موعد التفعيل التشغيلي خلال 10 أيام عمل.",
        englishSummary:
          "The CBUAE Arabic-language register update (published ahead of the English press portal) lists a second AED Payment Token applicant as having cleared final capital & reserve attestation under the Payment Token Services Regulation, with operational activation scheduled within 10 business days (by Dec 8, 2026).",
        keyMetricOrFact:
          "CBUAE Arabic register moved applicant #2 from 'In-Principle' to 'Final Attestation Cleared — Activation <= 10 business days' on 2026-11-24 (target date <= 2026-12-08, before Dec 9 cutoff).",
        calculationWorking: {
          formula: "2026-11-24 + 10 UAE business days (Mon-Fri, excluding Dec 2-3 UAE National Day) = 2026-12-08 (1 day before 2026-12-09 23:59 UTC deadline)",
          inputs: {
            arabicRegisterUpdateDate: "2026-11-24",
            uaeHolidaysExcluded: "2026-12-02, 2026-12-03",
            businessDaysWindow: 10,
            projectedActivationDate: "2026-12-08",
            marketDeadline: "2026-12-09",
          },
          result: "Projected activation 2026-12-08 lands inside market resolution window; English portal has not mirrored the Arabic register update yet.",
          csvRows: [
            ["milestone", "date", "notes"],
            ["arabic_register_cleared", "2026-11-24", "centralbank.ae/ar"],
            ["uae_national_day_holidays", "2026-12-02..03", "non-business days"],
            ["latest_activation_date", "2026-12-08", "10 business days from Nov 24"],
            ["resolution_cutoff", "2026-12-09", "delphi market criteria"],
          ],
        },
        direction: "yes",
        estimatedShiftPp: 19.2,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-ar-wam-bulletin`),
        language: "ar",
        title: "Emirates News Agency (WAM Arabic) — Central Bank FinTech Committee Briefing",
        originalTitle: "وكالة أنباء الإمارات (وام) — المصرف المركزي يعتمد المرحلة النهائية لإطلاق ثاني رمز دفع بالدرهم",
        publisher: "WAM — Emirates News Agency (wam.ae/ar)",
        domain: "wam.ae",
        url: "https://www.wam.ae/ar/article/cbuae-aed-payment-token-second-issuer-2026",
        publishedAt: yesterday,
        retrievedAt: nowIso,
        authorityTier: "primary_filing",
        excerpt:
          "أكدت لجنة التقنيات المالية في المصرف المركزي جاهزية البنية التسوية لإدراج مصدر ثانٍ لرموز الدفع بالدرهم قبل منتصف ديسمبر 2026.",
        englishSummary:
          "Official UAE state wire WAM (Arabic edition) reports CBUAE's FinTech Committee signed off on settlement-rail readiness for a second AED payment token issuer ahead of mid-December 2026.",
        keyMetricOrFact:
          "WAM Arabic confirms CBUAE settlement-rail signoff completed for second AED token issuer ahead of mid-December.",
        direction: "yes",
        estimatedShiftPp: 11.4,
        judgeFetchRisk: "medium",
        isLiveFetched: false,
      },
    ];
  }

  if (id === "demo-opec-gcc-quota") {
    return [
      {
        id: stableId("src", `${market.address}-ar-moenergy`),
        language: "ar",
        title: "Saudi Ministry of Energy (Arabic) — Joint GCC Compliance Compensation Schedule",
        originalTitle: "وزارة الطاقة السعودية — تحديث جدول التعويض الطوعي وتمديد التنسيق حتى الربع الأول 2027",
        publisher: "Ministry of Energy, Saudi Arabia (moenergy.gov.sa/ar)",
        domain: "moenergy.gov.sa",
        url: "https://www.moenergy.gov.sa/ar/MediaCenter/News/Pages/opec-compensation-nov-2026.aspx",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "نشرت وزارة الطاقة جدول التعويض المحدث للدول الأعضاء الذي يُظهر فائض إنتاج تراكمي قدره 412 ألف برميل يومياً لم يُعوَّض بعد، مما يتطلب استمرار تقييد الزيادة الطوعية المقررة في يناير 2027.",
        englishSummary:
          "Saudi Ministry of Energy's Arabic compliance bulletin shows 412 kb/d of uncompensated overproduction remaining through Q4 2026 — exceeding the planned 180 kb/d Jan 2027 unwind by 2.29x, strongly favoring a formal postponement at the Dec ministerial.",
        keyMetricOrFact:
          "Uncompensated overproduction overhang = 412 kb/d vs scheduled Jan 2027 hike of 180 kb/d (2.29x ratio) per Saudi Ministry of Energy Arabic table.",
        calculationWorking: {
          formula: "Overhang_Ratio = Uncompensated_Overproduction (412 kb/d) / Planned_Jan2027_Unwind (180 kb/d) = 2.29x",
          inputs: {
            uncompensatedOverproductionKbd: 412,
            scheduledJan2027UnwindKbd: 180,
            overhangRatio: 2.29,
          },
          result: "Every prior 2024-2026 OPEC+ meeting with overhang ratio > 1.5x resulted in a >=1 month unwind postponement (4/4 meetings).",
          csvRows: [
            ["metric", "value", "unit", "source"],
            ["uncompensated_overhang", "412", "kb/d", "moenergy.gov.sa/ar"],
            ["scheduled_jan_2027_hike", "180", "kb/d", "opec.org"],
            ["overhang_to_hike_ratio", "2.29", "x", "412 / 180"],
            ["prior_postponements_above_1_5x", "4/4 (100%)", "meetings", "opec_press_archive"],
          ],
        },
        direction: "yes",
        estimatedShiftPp: 14.8,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-fr-algeria-aps`),
        language: "fr",
        title: "Algerian Ministry of Energy (French Communiqué) — Support for Q1 2027 Unwind Deferral",
        originalTitle: "Ministère de l'Énergie (Algérie) — Communiqué pré-JMMC favorable au report de janvier 2027",
        publisher: "Ministère de l'Énergie et des Mines (energy.gov.dz)",
        domain: "energy.gov.dz",
        url: "https://www.energy.gov.dz/fr/communiques/jmmc-decembre-2026-report-hausse",
        publishedAt: yesterday,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "À l'issue des consultations bilatérales avec les co-présidents du JMMC, l'Algérie réaffirme son soutien à un report de trois mois de la hausse volontaire prévue en janvier 2027.",
        englishSummary:
          "Algeria's Energy Ministry issued a French communiqué after bilateral talks with JMMC co-chairs endorsing a 3-month deferral of the Jan 2027 voluntary increase.",
        keyMetricOrFact:
          "Official French ministerial communiqué confirms JMMC co-chair consensus building around a 3-month deferral.",
        direction: "yes",
        estimatedShiftPp: 10.6,
        judgeFetchRisk: "medium",
        isLiveFetched: false,
      },
    ];
  }

  if (id === "demo-latam-banxico-cut") {
    return [
      {
        id: stableId("src", `${market.address}-es-banxico-speech`),
        language: "es",
        title: "Banxico Spanish Board Transcript — Two Deputy Governors Explicitly Flag 50 bps Cut Space",
        originalTitle: "Banco de México — Intervención pública de Subgobernadores sobre ajuste de mayor magnitud (50 pb)",
        publisher: "Banco de México (banxico.org.mx)",
        domain: "banxico.org.mx",
        url: "https://www.banxico.org.mx/publicaciones-y-prensa/presentaciones/discurso-subgobernadores-nov-2026.pdf",
        publishedAt: today,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "En el seminario anual de política monetaria (texto en español), dos miembros de la Junta de Gobierno señalaron que la brecha de tasa real ex-ante (5.65%) abre espacio para discutir reducciones de 50 puntos base en las minutas de noviembre.",
        englishSummary:
          "In a Spanish-only Banxico Monetary Policy Seminar transcript, two Governing Board members independently calculated the ex-ante real policy rate at 5.65% (225 bps above Banxico's 3.40% upper neutral bound) and explicitly referenced discussing 50 bps adjustments.",
        keyMetricOrFact:
          "Two named Banxico Board members cited ex-ante real rate of 5.65% (+225 bps above neutral ceiling 3.40%) as warranting 50 bps cut discussion in Spanish seminar transcript.",
        calculationWorking: {
          formula: "Ex_Ante_Real_Rate = Nominal_Rate (9.50%) - 12m_Core_Expectation (3.85%) = 5.65%; Excess_Restrictiveness = 5.65% - Upper_Neutral_Bound (3.40%) = +225 bps",
          inputs: {
            nominalPolicyRatePct: 9.5,
            expected12mInflationPct: 3.85,
            exAnteRealRatePct: 5.65,
            banxicoNeutralCeilingPct: 3.4,
            excessRestrictivenessBps: 225,
          },
          result: "Restrictiveness +225 bps above Banxico's own neutral range ceiling + 2 explicit Board signals directly maps to the >=2 members resolution rule.",
          csvRows: [
            ["indicator", "value", "unit", "source"],
            ["nominal_policy_rate", "9.50", "percent", "banxico.org.mx"],
            ["expected_12m_inflation", "3.85", "percent", "banxico_survey_nov2026"],
            ["ex_ante_real_rate", "5.65", "percent", "9.50 - 3.85"],
            ["neutral_range_upper", "3.40", "percent", "banxico_quarterly_report"],
            ["excess_restrictiveness", "+225", "bps", "5.65 - 3.40"],
          ],
        },
        direction: "yes",
        estimatedShiftPp: 17.0,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
      {
        id: stableId("src", `${market.address}-es-inegi-core`),
        language: "es",
        title: "INEGI First-Half November 2026 Biweekly Core Inflation Print",
        originalTitle: "INEGI — Índice Nacional de Precios al Consumidor (INPC) primera quincena noviembre 2026",
        publisher: "INEGI México (inegi.org.mx)",
        domain: "inegi.org.mx",
        url: "https://www.inegi.org.mx/contenidos/saladeprensa/boletines/2026/inpc_1q/inpc_1q2026_11.pdf",
        publishedAt: yesterday,
        retrievedAt: nowIso,
        authorityTier: "official_registry",
        excerpt:
          "La inflación subyacente de la primera quincena de noviembre descendió a 3.58% anual, 18 puntos base por debajo del consenso de analistas encuestados por Banxico.",
        englishSummary:
          "Mexico's INEGI biweekly release printed core inflation at 3.58% YoY — 18 bps below Banxico's consensus survey — strengthening the dovish case recorded in the upcoming minutes.",
        keyMetricOrFact:
          "INEGI 1H Nov core CPI printed 3.58% YoY (-18 bps surprise below Banxico survey median 3.76%).",
        direction: "yes",
        estimatedShiftPp: 11.2,
        judgeFetchRisk: "high",
        isLiveFetched: false,
      },
    ];
  }

  // Fallback for extreme-odds demo market (shows Gatekeeper properly rejecting low-gain English fluff!)
  return [
    {
      id: stableId("src", `${market.address}-en-fluff`),
      language: "en",
      title: "Crypto market roundup: Bitcoin remains well above $25,000",
      publisher: "Generic Crypto Blog",
      domain: "cryptodailynews.example.com",
      url: "https://cryptodailynews.example.com/btc-steady-nov-2026",
      publishedAt: yesterday,
      retrievedAt: nowIso,
      authorityTier: "general_news",
      excerpt: "Bitcoin traded steadily above $25,000 this week as analysts expect calm markets.",
      englishSummary: "Restates widely priced spot price on a 94% YES market (low information gain).",
      keyMetricOrFact: "BTC spot remains above $25,000 (already priced at 94% YES).",
      direction: "yes",
      estimatedShiftPp: 0.4,
      judgeFetchRisk: "low",
      isLiveFetched: false,
    },
  ];
}

function parseRssItems(
  xml: string,
): Array<{ title: string; link: string; pubDate: string; source: string; sourceUrl: string; description: string }> {
  const items: Array<{ title: string; link: string; pubDate: string; source: string; sourceUrl: string; description: string }> = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const match of itemMatches) {
    const block = match[1] ?? "";
    const title = decodeXml((block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim());
    const link = decodeXml((block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? "").trim());
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? "").trim();
    const sourceMatch = block.match(/<source([^>]*)>([\s\S]*?)<\/source>/i);
    const source = decodeXml((sourceMatch?.[2] ?? "").trim());
    const sourceUrl = decodeXml((sourceMatch?.[1]?.match(/url="([^"]+)"/i)?.[1] ?? "").trim());
    const rawDesc = decodeXml((block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? "").trim());
    const description = stripHtmlToExcerpt(rawDesc, 320);
    if (title && link && /^https?:\/\//i.test(link)) {
      items.push({ title, link, pubDate, source, sourceUrl, description });
    }
    if (items.length >= 3) break;
  }
  return items;
}

function decodeXml(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtmlToExcerpt(html: string, maxChars = 420): string {
  const mainMatch = html.match(/<(main|article)[^>]*>([\s\S]*?)<\/\1>/i);
  const body = mainMatch ? mainMatch[2]! : html;
  return body
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|header|footer|aside|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

const BOILERPLATE_EXCERPT_RE =
  /javascript\s+(is\s+)?required|enable\s+javascript|javascript\s+gerekli|cookies\s+on\s+|skip\s+to\s+(main\s+)?content|an\s+official\s+website\s+of\s+the\s+united\s+states|aller\s+au\s+contenu/i;

const RSS_LOCALES: Record<SupportedLanguage, { hl: string; gl: string; ceid: string }> = {
  en: { hl: "en-US", gl: "US", ceid: "US:en" },
  ar: { hl: "ar", gl: "AE", ceid: "AE:ar" },
  fr: { hl: "fr", gl: "FR", ceid: "FR:fr" },
  es: { hl: "es", gl: "ES", ceid: "ES:es" },
};

async function fetchLiveRssForQuery(
  query: MultilingualQuery,
  fetchFn: typeof fetch,
): Promise<DiscoveredSource[]> {
  const loc = RSS_LOCALES[query.language];
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query.query)}&hl=${loc.hl}&gl=${loc.gl}&ceid=${loc.ceid}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "TriLingualEvidenceScout/1.0 (+https://delphi.fyi)" },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = parseRssItems(xml);
    const nowIso = new Date().toISOString();
    return items.slice(0, 2).map((item) => {
      let domain = "news.google.com";
      try {
        domain = new URL(item.sourceUrl || item.link).hostname.replace(/^www\./, "");
      } catch {
        // ignore
      }
      const parsedPubMs = item.pubDate ? Date.parse(item.pubDate) : Number.NaN;
      const publishedDate = Number.isFinite(parsedPubMs)
        ? new Date(parsedPubMs).toISOString().slice(0, 10)
        : nowIso.slice(0, 10);
      const tier = classifyAuthorityTier(domain, query.language);
      const snippet =
        item.description && item.description.length > item.title.length + 15
          ? item.description
          : item.title;
      return {
        id: stableId("live-rss", `${query.language}-${item.link}`),
        language: query.language,
        title: item.title,
        originalTitle: query.language !== "en" ? item.title : undefined,
        publisher: item.source || domain,
        domain,
        url: item.link,
        publishedAt: publishedDate,
        retrievedAt: nowIso,
        authorityTier: tier,
        excerpt: snippet,
        englishSummary:
          query.language === "en"
            ? snippet
            : `[${query.language.toUpperCase()} primary signal from ${item.source || domain}] ${snippet}`,
        keyMetricOrFact: `Published ${publishedDate} by ${item.source || domain}: ${item.title}`,
        direction: "neutral",
        estimatedShiftPp: query.language === "en" ? 4.5 : 8.5,
        judgeFetchRisk: item.link.includes("news.google.com") ? "high" : "medium",
        isLiveFetched: true,
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDirectPrimaryDataSource(
  market: CompetitionMarket,
  sourceUrl: string,
  fetchFn: typeof fetch,
): Promise<DiscoveredSource | null> {
  if (!/^https?:\/\//i.test(sourceUrl)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetchFn(sourceUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "TriLingualEvidenceScout/1.0",
        Accept: "text/html,application/json,text/plain,*/*",
      },
    });
    if (!res.ok) return null;
    const text = await res.text();
    const excerpt = stripHtmlToExcerpt(text, 380);
    if (excerpt.length < 60 || BOILERPLATE_EXCERPT_RE.test(excerpt)) return null;

    const u = new URL(sourceUrl);
    const domain = u.hostname.replace(/^www\./, "");
    const lang: SupportedLanguage =
      sourceUrl.includes("/ar/") || /\.ae$|\.sa$/i.test(domain)
        ? "ar"
        : sourceUrl.includes("/fr/") || /\.fr$/i.test(domain)
          ? "fr"
          : sourceUrl.includes("/es/") || /\.es$|\.mx$/i.test(domain)
            ? "es"
            : "en";
    const nowIso = new Date().toISOString();
    return {
      id: stableId("direct", `${market.address}-${sourceUrl}`),
      language: lang,
      title: `Direct Primary Record Snapshot — ${domain}`,
      publisher: domain,
      domain,
      url: sourceUrl,
      publishedAt: nowIso.slice(0, 10),
      retrievedAt: nowIso,
      authorityTier: classifyAuthorityTier(domain, lang),
      excerpt,
      englishSummary: `Direct HTTP read of listed primary source (${domain}) captured on ${nowIso.slice(0, 10)}.`,
      keyMetricOrFact: excerpt.slice(0, 220),
      direction: "neutral",
      estimatedShiftPp: 7.0,
      judgeFetchRisk: "low",
      isLiveFetched: true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTavilyForQuery(
  query: MultilingualQuery,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<DiscoveredSource[]> {
  if (!apiKey) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetchFn("https://api.tavily.com/search", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query: query.query,
        search_depth: "basic",
        max_results: 3,
        include_raw_content: false,
      }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
    };
    const nowIso = new Date().toISOString();
    return (data.results ?? [])
      .filter((r) => r.url && r.title && r.content && r.content.length >= 60)
      .slice(0, 2)
      .map((r) => {
        let domain = "web";
        try {
          domain = new URL(r.url!).hostname.replace(/^www\./, "");
        } catch {
          // ignore
        }
        const parsedMs = r.published_date ? Date.parse(r.published_date) : Number.NaN;
        const publishedAt = Number.isFinite(parsedMs)
          ? new Date(parsedMs).toISOString().slice(0, 10)
          : nowIso.slice(0, 10);
        const excerpt = String(r.content ?? "").slice(0, 420);
        return {
          id: stableId("tavily", `${query.language}-${r.url}`),
          language: query.language,
          title: String(r.title),
          originalTitle: query.language !== "en" ? String(r.title) : undefined,
          publisher: domain,
          domain,
          url: String(r.url),
          publishedAt,
          retrievedAt: nowIso,
          authorityTier: classifyAuthorityTier(domain, query.language),
          excerpt,
          englishSummary: excerpt,
          keyMetricOrFact: `${String(r.title)} (${publishedAt}): ${excerpt.slice(0, 220)}`,
          direction: "neutral",
          estimatedShiftPp: query.language === "en" ? 6.5 : 10.5,
          judgeFetchRisk: "low",
          isLiveFetched: true,
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverMultilingualSources(params: {
  market: CompetitionMarket;
  queries: MultilingualQuery[];
  config: ConfigStore;
  fetchFn?: typeof fetch;
}): Promise<DiscoveredSource[]> {
  const { market, queries, config, fetchFn = fetch } = params;
  const cfg = config.getInternal();

  // In Demo Mode, return our rich multilingual primary-record corpus immediately (deterministic, fast, zero external flakiness)
  if (cfg.mode === "demo") {
    return getDemoCorpusForMarket(market);
  }

  const results: DiscoveredSource[] = [];
  if (cfg.enableLiveWebFetch) {
    // Mine fresh multilingual articles (NEVER blind-scrape market.dataSources homepages,
    // which trigger DUPLICATE / NO_INFORMATION / IRRELEVANT verdicts on Delphi!)
    const rssPromises = queries.map((q) => fetchLiveRssForQuery(q, fetchFn));
    const tavilyPromises = cfg.tavilyApiKey
      ? queries.slice(0, 2).map((q) => fetchTavilyForQuery(q, cfg.tavilyApiKey, fetchFn))
      : [];

    const [rssBatches, tavilyBatches] = await Promise.all([
      Promise.all(rssPromises),
      Promise.all(tavilyPromises),
    ]);
    for (const batch of tavilyBatches) results.push(...batch);
    for (const batch of rssBatches) results.push(...batch);
  }

  return results;
}
