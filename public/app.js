// TriLingual Evidence Scout — Local Control Deck Client

const state = {
  status: null,
  markets: [],
  entryStates: {},
  candidates: [],
  submissions: [],
  telemetry: null,
  activeCandidate: null,
  termsData: null,
};

// Light-dismiss fallback for browsers without native <dialog closedby="any">
if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
  });
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showBanner(msg, type = "ok") {
  const el = document.getElementById("alert-banner");
  el.textContent = msg;
  el.className = `alert-banner ${type}`;
  el.hidden = false;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatUsdc(baseUnits) {
  const n = Number(baseUnits || 0);
  if (!Number.isFinite(n)) return "$0.00";
  return `$${(n / 1_000_000).toFixed(2)}`;
}

function formatHoursUntil(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "--";
  if (ms <= 0) return "CLOSED";
  const hrs = Math.round(ms / 3600_000);
  return hrs >= 48 ? `${Math.round(hrs / 24)}d (${hrs}h)` : `${hrs}h left`;
}

// ── Tabs (accessible roving tabindex + Arrow/Home/End keyboard navigation) ──
const tablist = document.querySelector('[role="tablist"]');
const tabs = Array.from(document.querySelectorAll('[role="tab"]'));

function selectTab(targetTab, moveFocus = false) {
  const target = targetTab.dataset.tab;
  for (const t of tabs) {
    const active = t === targetTab;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
    t.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[role="tabpanel"]')) {
    panel.hidden = panel.id !== `panel-${target}`;
  }
  targetTab.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (moveFocus) targetTab.focus();
}

for (const tab of tabs) {
  tab.addEventListener("click", () => selectTab(tab));
}

tablist?.addEventListener("keydown", (e) => {
  const idx = tabs.indexOf(document.activeElement);
  if (idx < 0) return;
  let nextIdx = idx;
  if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
  else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = tabs.length - 1;
  else return;
  e.preventDefault();
  selectTab(tabs[nextIdx], true);
});

// ── Rendering ─────────────────────────────────────────────────────────────
function renderStatus() {
  const s = state.status;
  if (!s) return;

  const pill = document.getElementById("mode-pill");
  if (s.config.mode === "live") {
    pill.textContent = "LIVE DELPHI MAINNET";
    pill.className = "mode-pill mode-live";
  } else {
    pill.textContent = "SAFE DEMO MODE";
    pill.className = "mode-pill mode-demo";
  }

  const q = s.qualification;
  document.getElementById("qual-judged").textContent = String(q.judgedNonManipulationCount);
  document.getElementById("qual-markets").textContent = String(q.distinctMarketsCount);
  document.getElementById("qual-pct").textContent = `${q.progressPercent}%`;

  const fill = document.getElementById("qual-progress-fill");
  const bar = document.getElementById("qual-progress-bar");
  fill.style.width = `${q.progressPercent}%`;
  bar.setAttribute("aria-valuenow", String(q.progressPercent));

  const qualBadge = document.getElementById("qual-badge");
  if (q.isQualified) {
    qualBadge.textContent = "QUALIFIED FOR PRIZES";
    qualBadge.className = "badge badge-green";
  } else {
    qualBadge.textContent = "IN PROGRESS";
    qualBadge.className = "badge badge-amber";
  }

  document.getElementById("kpi-judgment-usdc").textContent = `$${q.totalJudgmentUsdc.toFixed(2)}`;
  document.getElementById("kpi-held-usdc").textContent = `$${q.heldJudgmentUsdc.toFixed(2)}`;
  document.getElementById("kpi-paid-usdc").textContent = `$${q.paidJudgmentUsdc.toFixed(2)}`;
  document.getElementById("kpi-settle-usdc").textContent = `$${q.totalSettlementUpToUsdc.toFixed(2)}`;

  const tierEl = document.getElementById("kpi-tier");
  tierEl.textContent = q.tierStatus.toUpperCase();
  tierEl.style.color =
    q.tierStatus === "standard" || q.tierStatus === "trusted" || q.tierStatus === "expert" || q.tierStatus === "oracle"
      ? "#34d399"
      : q.tierStatus === "watch"
        ? "#fcd34d"
        : "#fda4af";

  document.getElementById("kpi-accept-rate").textContent = `${q.acceptanceRatePercent}%`;
  const blockAt = q.strikesBlockAt || 3;
  const strikesEl = document.getElementById("kpi-strikes");
  strikesEl.textContent = `${q.manipulationStrikes24h} / ${blockAt}`;
  strikesEl.style.color = q.manipulationStrikes24h >= blockAt - 1 ? "#fda4af" : "";

  const yieldEl = document.getElementById("kpi-yield");
  if (yieldEl) {
    yieldEl.textContent = q.standing?.yield
      ? `Yield: ${q.standing.yield.value.toFixed(2)} nats`
      : `Cap: ${q.standing?.submissionsPerMarket ?? 3}/mkt`;
  }

  const lim = s.limits;
  const friendlyWarning =
    s.authWarning && /not found/i.test(s.authWarning)
      ? "Waiting for DoraHacks → Delphi hourly wallet sync (404 gate off)."
      : s.authWarning;
  document.getElementById("kpi-limits").textContent = lim
    ? `Hourly left: ${lim.submitsLeftThisHour} · Daily cap left: ${formatUsdc(lim.dailyCapLeft)}`
    : friendlyWarning || "Add Mainnet API key to query live account limits.";

  // Multilingual breakdown from candidates
  const counts = { ar: 0, fr: 0, es: 0, en: 0 };
  let approved = 0;
  let blocked = 0;
  for (const c of state.candidates) {
    counts[c.language] = (counts[c.language] || 0) + 1;
    if (c.gatekeeper.verdict === "APPROVE") approved += 1;
    if (c.gatekeeper.verdict === "BLOCK") blocked += 1;
  }
  document.getElementById("kpi-langs").innerHTML = `
    <span class="lang-chip lang-ar">AR ${counts.ar}</span>
    <span class="lang-chip lang-fr">FR ${counts.fr}</span>
    <span class="lang-chip lang-es">ES ${counts.es}</span>
    <span class="lang-chip lang-en">EN ${counts.en}</span>
  `;
  document.getElementById("kpi-approved").textContent = String(approved);
  document.getElementById("kpi-blocked").textContent = String(blocked);

  // Sync feedback wallet default
  const fbWallet = document.getElementById("fb-wallet");
  if (!fbWallet.value && s.config.walletAddress) {
    fbWallet.value = s.config.walletAddress;
  }
}

function renderMarkets() {
  const tbody = document.getElementById("markets-tbody");
  const select = document.getElementById("man-market");
  if (state.markets.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No competition markets returned right now. Click Refresh Markets or switch to Safe Demo Mode in API &amp; Mode to test end-to-end.</td></tr>';
    select.innerHTML = '<option value="">No markets available</option>';
    return;
  }

  // Sort Open + Active-Cutoff + 20%-80% Sweet-Spot markets to the top, CLOSED to the bottom
  const sortedMarkets = [...state.markets].sort((a, b) => {
    const rank = (m) => {
      const msLeft = Date.parse(m.evidenceCutoffAt) - Date.now();
      const open = m.status === "open" && (!Number.isFinite(msLeft) || msLeft > 15 * 60_000);
      if (!open) return -1000;
      const p = m.odds.yes;
      const sweet = p >= 0.2 && p <= 0.8 ? 100 : 0;
      return sweet + 4 * p * (1 - p) * 50 + Math.min(30, m.judgmentPotUsdc || 0);
    };
    return rank(b) - rank(a);
  });

  select.innerHTML = sortedMarkets
    .map((m) => `<option value="${escapeHtml(m.address)}">${escapeHtml(m.question.slice(0, 90))}</option>`)
    .join("");

  tbody.innerHTML = sortedMarkets
    .map((m) => {
      const entry = state.entryStates[m.address.toLowerCase()];
      const yesPct = Math.round(m.odds.yes * 100);
      const sweet = yesPct >= 20 && yesPct <= 80;
      const maxSlots = entry?.standing?.submissionsPerMarket ?? 3;
      const slotsLeft = entry ? entry.remainingOnMarket : maxSlots;
      const potLeft = entry
        ? formatUsdc(entry.judgementPotRemainingBaseUnits)
        : typeof m.judgmentPotUsdc === "number"
          ? `$${m.judgmentPotUsdc.toFixed(2)}`
          : "--";
      const langs = (m.priorityLanguages || ["en"])
        .map((l) => `<span class="lang-chip lang-${escapeHtml(l)}">${escapeHtml(String(l).toUpperCase())}</span>`)
        .join("");

      return `
        <tr>
          <th scope="row">
            <span class="market-title">${escapeHtml(m.question)}</span>
            <div class="market-meta-row">
              ${langs}
              <span class="badge badge-violet">${escapeHtml(m.category)}</span>
              <span>${escapeHtml(m.regionHint || "")}</span>
              <code>${escapeHtml(m.address.slice(0, 10))}...</code>
            </div>
          </th>
          <td>
            <span class="badge ${sweet ? "badge-green" : "badge-amber"}">${yesPct}% YES</span>
            <div class="muted" style="font-size:0.74rem;margin-top:0.2rem">${sweet ? "Sweet spot" : "Extreme odds"}</div>
          </td>
          <td>
            <strong>${slotsLeft} / ${maxSlots}</strong>
            <div class="muted" style="font-size:0.74rem">${entry && !entry.canSubmit ? escapeHtml(entry.reason || "closed") : "Open"}</div>
          </td>
          <td><strong>${potLeft}</strong></td>
          <td>${formatHoursUntil(m.evidenceCutoffAt)}</td>
          <td>
            <div class="panel-actions">
              <button type="button" class="btn btn-accent btn-sm" data-mine="${escapeHtml(m.address)}">Mine EN/AR/FR/ES</button>
              <a class="btn btn-ghost btn-sm" href="https://news.google.com/search?q=${encodeURIComponent(m.question.replace(/[?"]/g, "").slice(0, 90))}" target="_blank" rel="noopener noreferrer">Find News</a>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  for (const btn of tbody.querySelectorAll("[data-mine]")) {
    btn.addEventListener("click", async () => {
      const addr = btn.getAttribute("data-mine");
      btn.disabled = true;
      btn.textContent = "Mining...";
      try {
        const res = await api("/api/scout", {
          method: "POST",
          body: JSON.stringify({ marketAddress: addr, autoSubmit: false }),
        });
        showBanner(
          `Mined ${res.candidates.length} multilingual evidence candidate(s) for ${res.market.question.slice(0, 60)}...`,
          "ok",
        );
        await refreshAll();
        document.querySelector('[data-tab="candidates"]').click();
      } catch (e) {
        showBanner(e.message, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "Mine EN/AR/FR/ES";
      }
    });
  }
}

function renderCandidates() {
  const langFilter = document.getElementById("filter-lang").value;
  const verdictFilter = document.getElementById("filter-verdict").value;
  document.getElementById("tab-cand-count").textContent = String(state.candidates.length);

  const filtered = state.candidates.filter((c) => {
    if (langFilter !== "all" && c.language !== langFilter) return false;
    if (verdictFilter !== "all" && c.gatekeeper.verdict !== verdictFilter) return false;
    return true;
  });

  const container = document.getElementById("candidates-list");
  if (filtered.length === 0) {
    container.innerHTML =
      '<div class="empty-state"><p>No evidence candidates match your filter. Click <strong>Mine All Markets</strong> to scan EN, AR, FR, and ES primary sources.</p></div>';
    return;
  }

  container.innerHTML = filtered
    .map((c) => {
      const g = c.gatekeeper;
      const verdictClass =
        g.verdict === "APPROVE"
          ? "badge-green"
          : g.verdict === "REVIEW"
            ? "badge-amber"
            : "badge-rose";
      const cardClass =
        g.verdict === "APPROVE"
          ? "verdict-approve"
          : g.verdict === "BLOCK"
            ? "verdict-block"
            : "";

      const blocksHtml =
        g.hardBlocks.length > 0
          ? `<div class="cand-blocks"><strong>Gatekeeper Blocked:</strong> ${escapeHtml(g.hardBlocks.join(" • "))}</div>`
          : "";
      const warnsHtml =
        g.warnings.length > 0
          ? `<div class="cand-warns"><strong>Caution:</strong> ${escapeHtml(g.warnings.join(" • "))}</div>`
          : "";

      const adapterBadge = c.adapterId
        ? `<span class="badge badge-violet">${escapeHtml(c.adapterId)}</span>`
        : "";
      const auditorBadge = c.auditorDecision
        ? `<span class="badge ${c.auditorDecision === "PASS" ? "badge-green" : c.auditorDecision === "REVIEW" ? "badge-amber" : "badge-rose"}">AUDIT: ${escapeHtml(c.auditorDecision)}</span>`
        : "";
      const velBadge = c.oddsVelocity
        ? `<span class="badge ${c.oddsVelocity.pricedInTriggered ? "badge-rose" : "badge-cyan"}">60m/6h Δ: ${c.oddsVelocity.deltaProb60mPp}pp/${c.oddsVelocity.deltaProb6hPp}pp</span>`
        : "";
      const crowdBadge = c.crowding
        ? `<span class="badge ${c.crowding.decision === "BLOCK" ? "badge-rose" : c.crowding.decision === "REVIEW" ? "badge-amber" : "badge-cyan"}">selfCrowd: ${c.crowding.selfCrowdScore} · extRisk: ${c.crowding.externalCrowdRisk}</span>`
        : "";
      const resAuditBadge = c.resolutionAudit
        ? `<span class="badge ${c.resolutionAudit.passed ? "badge-green" : "badge-amber"}">ResAudit: ${c.resolutionAudit.passed ? "OK" : "AMBIG"}</span>`
        : "";
      const staleBadge = c.staleSource
        ? `<span class="badge ${c.staleSource.decision === "PASS" ? "badge-green" : c.staleSource.decision === "REVIEW" ? "badge-amber" : "badge-rose"}">Freshness: ${c.staleSource.decision}</span>`
        : "";
      const evNatsBadge =
        typeof c.expectedNats === "number"
          ? `<span class="badge badge-green">ExpNats: ${c.expectedNats.toFixed(3)} · Prio: ${(c.priorityScore ?? 0).toFixed(1)}</span>`
          : "";

      return `
        <article class="cand-card ${cardClass}">
          <div class="cand-top">
            <div class="cand-tags">
              <span class="lang-chip lang-${escapeHtml(c.language)}">${escapeHtml(String(c.language).toUpperCase())}</span>
              <span class="badge badge-cyan">${escapeHtml(c.source.authorityTier.replace("_", " ").toUpperCase())}</span>
              ${adapterBadge}
              ${auditorBadge}
              ${resAuditBadge}
              ${staleBadge}
              ${velBadge}
              ${crowdBadge}
              ${evNatsBadge}
              <span class="badge ${verdictClass}">${g.verdict}</span>
              ${c.status === "submitted" ? '<span class="badge badge-violet">SUBMITTED</span>' : ""}
            </div>
            <span class="score-pill ${verdictClass}">${g.totalScore}/100</span>
          </div>
          <p class="cand-market">${escapeHtml(c.marketQuestion)}</p>
          <h3 class="cand-title">${escapeHtml(c.source.title)}</h3>
          <p class="cand-excerpt">${escapeHtml(c.source.englishSummary)}</p>
          <div class="cand-metrics">
            <span>Shift Est: <strong>+${c.derivedDeltaPp ?? g.estimatedConfidenceDeltaPp} pp</strong></span>
            <span>EV: <strong>$${g.expectedValueUsdc.toFixed(2)}</strong></span>
            <span>Bundle: <strong>${g.bundleItemCount}/3 items</strong>${c.attachments.length ? ` (+${escapeHtml(c.attachments[0].filename)})` : ""}</span>
          </div>
          ${blocksHtml}
          ${warnsHtml}
          <div class="cand-footer">
            <span class="muted" style="font-size:0.75rem">${escapeHtml(c.source.domain)} · ${escapeHtml(c.source.publishedAt)}</span>
            <button type="button" class="btn btn-sm ${g.verdict === "APPROVE" && c.status !== "submitted" ? "btn-primary" : "btn-ghost"}" data-inspect="${escapeHtml(c.id)}">
              ${c.status === "submitted" ? "View Submitted" : "Inspect & Approve"}
            </button>
          </div>
        </article>
      `;
    })
    .join("");

  for (const btn of container.querySelectorAll("[data-inspect]")) {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-inspect");
      const cand = state.candidates.find((x) => x.id === id);
      if (cand) openInspectDialog(cand);
    });
  }
}

function renderSubmissions() {
  document.getElementById("tab-sub-count").textContent = String(state.submissions.length);
  const tbody = document.getElementById("subs-tbody");
  if (state.submissions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No submissions recorded yet.</td></tr>';
    return;
  }

  tbody.innerHTML = state.submissions
    .map((sub) => {
      const m = sub.markets[0];
      const verdict = m?.verdict || sub.status;
      const badgeCls =
        verdict.toLowerCase() === "accepted"
          ? "badge-green"
          : verdict.toLowerCase() === "duplicate" || verdict.toLowerCase() === "manipulation"
            ? "badge-rose"
            : "badge-amber";
      const bounty = m?.bounty ? `${formatUsdc(m.bounty.amount)} (${escapeHtml(m.bounty.state)})` : "$0.00";
      const settle = m?.settlementUpTo ? formatUsdc(m.settlementUpTo) : "--";
      const items = `${sub.note ? 1 : 0} note · ${sub.links.length} link · ${sub.files.length} file`;
      return `
        <tr>
          <th scope="row">
            <code>${escapeHtml(sub.id)}</code>
            <div class="muted" style="font-size:0.72rem">${new Date(sub.createdAt).toLocaleString()}</div>
          </th>
          <td><code>${escapeHtml((m?.marketAddress || "--").slice(0, 14))}...</code></td>
          <td>
            <span class="badge ${badgeCls}">${escapeHtml(verdict.toUpperCase())}</span>
            ${m?.reason ? `<div class="muted" style="font-size:0.74rem;margin-top:0.2rem">${escapeHtml(m.reason)}</div>` : ""}
          </td>
          <td><strong>${bounty}</strong></td>
          <td>${settle}</td>
          <td>${items}</td>
        </tr>
      `;
    })
    .join("");
}

function renderTelemetry() {
  const t = state.telemetry;
  if (!t) return;
  const s = t.summary;
  document.getElementById("tel-calls").textContent = String(s.totalCalls);
  document.getElementById("tel-latency").textContent = `${s.p50LatencyMs}ms / ${s.p95LatencyMs}ms`;
  document.getElementById("tel-errors").textContent = `${s.errorCount} / ${s.rateLimitHits}`;
  document.getElementById("tel-drift").textContent = `${s.schemaDriftCount} / ${s.warningCount}`;

  const logEl = document.getElementById("telemetry-log");
  if (!t.events.length) {
    logEl.textContent = "No API calls recorded yet.";
    return;
  }
  logEl.textContent = t.events
    .slice(0, 30)
    .map(
      (e) =>
        `[${e.at.slice(11, 19)}] [${e.mode.toUpperCase()}] [${e.category.toUpperCase()}] ${e.method} ${e.endpoint} -> HTTP ${e.status} (${e.latencyMs}ms)${e.errorCode ? ` err=${e.errorCode}` : ""}${e.schemaEdgeCase ? ` drift=${e.schemaEdgeCase}` : ""}${e.requestId ? ` req=${e.requestId.slice(0, 8)}` : ""}`,
    )
    .join("\n");
}

// ── Dialogs ───────────────────────────────────────────────────────────────
function openInspectDialog(cand) {
  state.activeCandidate = cand;
  const dlg = document.getElementById("dlg-inspect");
  const g = cand.gatekeeper;

  document.getElementById("inspect-meta").innerHTML = `
    <span class="lang-chip lang-${escapeHtml(cand.language)}">${escapeHtml(String(cand.language).toUpperCase())}</span>
    <span class="badge badge-cyan">Score ${g.totalScore}/100 (${g.verdict})</span>
    <span class="badge badge-violet">Bundle ${g.bundleItemCount}/3 items</span>
    <span class="badge badge-green">Est Shift +${g.estimatedConfidenceDeltaPp} pp · EV $${g.expectedValueUsdc.toFixed(2)}</span>
  `;

  document.getElementById("inspect-checks").innerHTML = g.checks
    .map(
      (ch) => `
      <div class="check-row ${ch.passed ? "pass" : "fail"}">
        <strong>${escapeHtml(ch.name)}</strong>
        <span>${escapeHtml(ch.detail)}</span>
      </div>
    `,
    )
    .join("");

  const noteEl = document.getElementById("inspect-note");
  noteEl.value = cand.composedNote;
  document.getElementById("inspect-char-count").textContent = String(noteEl.value.length);
  document.getElementById("inspect-link").value = cand.links[0] || "";

  const attBox = document.getElementById("inspect-attachment-box");
  if (cand.attachments.length > 0) {
    const att = cand.attachments[0];
    document.getElementById("inspect-att-name").textContent = att.filename;
    document.getElementById("inspect-att-size").textContent = `${att.sizeBytes} bytes (${att.contentType})`;
    document.getElementById("inspect-att-content").textContent =
      typeof att.content === "string" ? att.content : "[binary attachment]";
    attBox.hidden = false;
  } else {
    attBox.hidden = true;
  }

  const submitBtn = document.getElementById("btn-confirm-submit");
  submitBtn.disabled = cand.status === "submitted" || g.hardBlocks.length > 0;
  submitBtn.textContent =
    cand.status === "submitted"
      ? "Already Submitted"
      : g.hardBlocks.length > 0
        ? "Blocked by Gatekeeper"
        : "Approve & Submit to Delphi";

  dlg.showModal();
}

document.getElementById("inspect-note").addEventListener("input", (e) => {
  document.getElementById("inspect-char-count").textContent = String(e.target.value.length);
});

document.getElementById("btn-confirm-submit").addEventListener("click", async () => {
  if (!state.activeCandidate) return;
  const btn = document.getElementById("btn-confirm-submit");
  btn.disabled = true;
  btn.textContent = "Submitting...";
  try {
    const note = document.getElementById("inspect-note").value;
    const link = document.getElementById("inspect-link").value.trim();
    const res = await api("/api/submit", {
      method: "POST",
      body: JSON.stringify({
        candidateId: state.activeCandidate.id,
        note,
        links: link ? [link] : [],
      }),
    });
    document.getElementById("dlg-inspect").close();
    const m = res.submission.markets[0];
    showBanner(
      `Submitted ${res.submission.id} -> Verdict: ${m?.verdict || res.submission.status}${m?.bounty ? ` · Bounty: ${formatUsdc(m.bounty.amount)}` : ""}`,
      "ok",
    );
    await refreshAll();
  } catch (e) {
    document.getElementById("dlg-inspect").close();
    showBanner(e.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "Approve & Submit to Delphi";
  }
});

// Settings Dialog
document.getElementById("btn-settings").addEventListener("click", () => {
  const cfg = state.status?.config;
  if (cfg) {
    document.getElementById("cfg-mode").value = cfg.mode;
    document.getElementById("cfg-threshold").value = String(cfg.gatekeeperApproveThreshold);
    document.getElementById("cfg-wallet").value = cfg.walletAddress || "";
    document.getElementById("cfg-agent-id").value = cfg.agentId || "";
    document.getElementById("cfg-agent-model").value = cfg.agentModel || "";
    document.getElementById("cfg-live-web").checked = Boolean(cfg.enableLiveWebFetch);
    document.getElementById("cfg-apikey").value = "";
  }
  document.getElementById("dlg-settings").showModal();
});

document.getElementById("btn-settings-cancel").addEventListener("click", () => {
  document.getElementById("dlg-settings").close();
});

document.getElementById("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const payload = {
      mode: document.getElementById("cfg-mode").value,
      gatekeeperApproveThreshold: Number(document.getElementById("cfg-threshold").value),
      walletAddress: document.getElementById("cfg-wallet").value.trim(),
      agentId: document.getElementById("cfg-agent-id").value.trim(),
      agentModel: document.getElementById("cfg-agent-model").value.trim(),
      enableLiveWebFetch: document.getElementById("cfg-live-web").checked,
    };
    const apiKey = document.getElementById("cfg-apikey").value.trim();
    if (apiKey) payload.apiKey = apiKey;

    await api("/api/config", { method: "POST", body: JSON.stringify(payload) });
    document.getElementById("dlg-settings").close();
    showBanner(`Updated configuration (Mode: ${payload.mode.toUpperCase()}).`, "ok");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

// Terms Dialog
document.getElementById("btn-terms").addEventListener("click", async () => {
  const dlg = document.getElementById("dlg-terms");
  const details = document.getElementById("terms-details");
  const check = document.getElementById("terms-confirm-check");
  const btn = document.getElementById("btn-accept-terms");
  check.checked = false;
  btn.disabled = true;
  details.textContent = "Fetching current Delphi Evidence Terms...";
  dlg.showModal();
  try {
    const res = await api("/api/terms");
    state.termsData = res.data;
    const safeTermsUrl = /^https?:\/\//i.test(String(res.data.url ?? "")) ? String(res.data.url) : "https://delphi.fyi/tos";
    details.innerHTML = `
      <div><strong>Current Version:</strong> <code>${escapeHtml(res.data.version)}</code></div>
      <div><strong>Terms URL:</strong> <a href="${escapeHtml(safeTermsUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safeTermsUrl)}</a></div>
      <div><strong>Account Status:</strong> ${
        res.data.acceptedAt
          ? `<span class="badge badge-green">ACCEPTED at ${escapeHtml(res.data.acceptedAt)}</span>`
          : `<span class="badge badge-amber">NOT YET ACCEPTED</span>`
      }</div>
    `;
  } catch (err) {
    details.textContent = err.message;
  }
});

document.getElementById("terms-confirm-check").addEventListener("change", (e) => {
  document.getElementById("btn-accept-terms").disabled = !e.target.checked || !state.termsData;
});

document.getElementById("btn-accept-terms").addEventListener("click", async () => {
  if (!state.termsData) return;
  try {
    const res = await api("/api/terms/accept", {
      method: "POST",
      body: JSON.stringify({ termsVersion: state.termsData.version }),
    });
    document.getElementById("dlg-terms").close();
    showBanner(`Accepted Delphi Evidence Terms version ${res.data.version}.`, "ok");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

// Manual Submission Dialog
document.getElementById("btn-manual-open").addEventListener("click", () => {
  document.getElementById("dlg-manual").showModal();
});
document.getElementById("btn-manual-cancel").addEventListener("click", () => {
  document.getElementById("dlg-manual").close();
});
document.getElementById("manual-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/submit", {
      method: "POST",
      body: JSON.stringify({
        marketAddress: document.getElementById("man-market").value,
        language: document.getElementById("man-lang").value,
        direction: document.getElementById("man-dir").value,
        links: [document.getElementById("man-link").value.trim()],
        note: document.getElementById("man-note").value.trim(),
        attachmentText: document.getElementById("man-att").value.trim(),
        attachmentName: "primary-excerpt.txt",
      }),
    });
    document.getElementById("dlg-manual").close();
    document.getElementById("manual-form").reset();
    showBanner(`Custom evidence submitted (${res.submission.id}).`, "ok");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

// ── Topbar & Tab Action Listeners ─────────────────────────────────────────
document.getElementById("btn-sweep").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Mining EN/AR/FR/ES...";
  try {
    const res = await api("/api/scout", {
      method: "POST",
      body: JSON.stringify({ autoSubmit: false }),
    });
    showBanner(
      `Mined ${res.candidatesDiscovered} multilingual candidates across ${res.marketsScanned} competition markets.`,
      "ok",
    );
    await refreshAll();
    document.querySelector('[data-tab="candidates"]').click();
  } catch (err) {
    showBanner(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "Mine All Markets";
  }
});

document.getElementById("btn-auto-sprint").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Running Sprint...";
  try {
    const res = await api("/api/scout", {
      method: "POST",
      body: JSON.stringify({ autoSubmit: true, maxPerMarket: 2 }),
    });
    showBanner(
      `Autonomous Sprint complete: ${res.submittedCount} high-gain bundles submitted -> ${res.qualification.judgedNonManipulationCount}/10 judged across ${res.qualification.distinctMarketsCount}/3 markets.`,
      "ok",
    );
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "Auto-Run Sprint";
  }
});

document.getElementById("btn-reset-demo").addEventListener("click", async () => {
  try {
    await api("/api/demo/reset", { method: "POST", body: JSON.stringify({ seed: true }) });
    showBanner("Safe Dry-Run Demo Simulator reset to initial 2-submission state.", "warn");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

const safeRefresh = () => {
  refreshAll().catch((err) => showBanner(err?.message || "Refresh failed", "err"));
};
document.getElementById("btn-refresh-markets").addEventListener("click", safeRefresh);
document.getElementById("btn-refresh-subs").addEventListener("click", safeRefresh);
document.getElementById("btn-refresh-telemetry").addEventListener("click", safeRefresh);
document.getElementById("filter-lang").addEventListener("change", renderCandidates);
document.getElementById("filter-verdict").addEventListener("change", renderCandidates);

document.getElementById("btn-load-draft").addEventListener("click", () => {
  if (!state.telemetry?.draft) return;
  document.getElementById("fb-area").value = state.telemetry.draft.area;
  document.getElementById("fb-title").value = state.telemetry.draft.title;
  document.getElementById("fb-text").value = state.telemetry.draft.text;
  showBanner("Populated $250 DX Feedback Bounty draft with verified SDK/OpenAPI drift + live telemetry.", "ok");
});

document.getElementById("btn-copy-feedback")?.addEventListener("click", async () => {
  const payload = {
    wallet: document.getElementById("fb-wallet").value.trim() || "0xYOUR_REGISTERED_DELPHI_WALLET",
    area: document.getElementById("fb-area").value,
    title: document.getElementById("fb-title").value.trim() || undefined,
    marketId: document.getElementById("fb-market").value.trim() || undefined,
    submissionId: document.getElementById("fb-submission").value.trim() || undefined,
    text: document.getElementById("fb-text").value.trim(),
    topic: "agent-competition-evidence-mining",
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    showBanner("Copied POST /v1/feedback JSON payload to clipboard.", "ok");
  } catch {
    showBanner("Clipboard unavailable — copy directly from the form fields.", "warn");
  }
});

document.getElementById("feedback-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/feedback", {
      method: "POST",
      body: JSON.stringify({
        area: document.getElementById("fb-area").value,
        wallet: document.getElementById("fb-wallet").value.trim(),
        title: document.getElementById("fb-title").value.trim(),
        marketId: document.getElementById("fb-market").value.trim() || undefined,
        submissionId: document.getElementById("fb-submission").value.trim() || undefined,
        text: document.getElementById("fb-text").value.trim(),
      }),
    });
    showBanner(`Feedback stored on Delphi Feedback API (ID: ${res.entry.id}).`, "ok");
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

// ── Autopilot Strip Rendering & Toggle ────────────────────────────────────
let autopilotPollTimer = null;

function renderAutopilot() {
  const ap = state.status?.autopilot;
  const scorecard = state.status?.scorecard || [];
  if (!ap) return;

  const strip = document.getElementById("autopilot-strip");
  const badge = document.getElementById("autopilot-badge");
  const summary = document.getElementById("autopilot-summary");
  const nextEl = document.getElementById("autopilot-next");
  const btn = document.getElementById("btn-autopilot");

  strip.classList.toggle("autopilot-on", Boolean(ap.running));
  if (ap.running) {
    btn.textContent = "Stop Autopilot";
    btn.className = "btn btn-ghost";
    badge.className = ap.activeBurst ? "badge badge-green" : "badge badge-cyan";
    badge.textContent = ap.activeBurst ? "BURST ACTIVE" : ap.inProgress ? "SCANNING..." : "AUTOPILOT ON";
    summary.textContent = ap.lastCycle
      ? `Cycle #${ap.lastCycle.cycleNumber}: ${ap.lastCycle.message} (Total auto-submitted: ${ap.totalSubmitted})`
      : `Sniper active (${ap.backgroundIntervalMinutes}m loop + polls ${ap.burstPollSeconds || 5}s after each completed burst cycle).`;
    nextEl.textContent = ap.nextRunAt
      ? `Next scan: ${new Date(ap.nextRunAt).toLocaleTimeString()}`
      : "Running cycle now...";
    if (!autopilotPollTimer) {
      autopilotPollTimer = setInterval(() => {
        refreshAll().catch(() => {});
      }, 15_000);
    }
  } else {
    btn.textContent = "Start Autopilot";
    btn.className = "btn btn-accent";
    badge.className = ap.pausedReason ? "badge badge-rose" : "badge badge-amber";
    badge.textContent = ap.pausedReason ? "PAUSED (SAFETY)" : "AUTOPILOT OFF";
    summary.textContent =
      ap.pausedReason ||
      (ap.lastCycle
        ? `Stopped · Last cycle: ${ap.lastCycle.message}`
        : "Sniper idle — click Start Autopilot for hands-free EV_nats winner selection & Catalyst Burst polling.");
    nextEl.textContent = "2/5 hourly slots reserved for bursts";
    if (autopilotPollTimer) {
      clearInterval(autopilotPollTimer);
      autopilotPollTimer = null;
    }
  }

  const catEl = document.getElementById("catalyst-countdown-list");
  const upcoming = ap.upcomingCatalysts || [];
  catEl.innerHTML = upcoming
    .slice(0, 5)
    .map((u) => {
      const mins = Math.round(u.minutesUntilTrigger);
      const when = u.inBurstNow
        ? "BURST NOW"
        : mins >= 120
          ? `in ${Math.round(mins / 60)}h`
          : `in ${Math.max(1, mins)}m`;
      return `<span class="catalyst-chip ${u.inBurstNow ? "burst-now" : ""}" title="${escapeHtml(u.triggerAtUtc)}"><strong>${escapeHtml(when)}</strong> ${escapeHtml(u.label.slice(0, 44))}</span>`;
    })
    .join("");

  const scEl = document.getElementById("adapter-scorecard-list");
  if (scorecard.length > 0) {
    scEl.innerHTML = scorecard
      .slice(0, 6)
      .map((r) => {
        const cls =
          r.calibratedStatus === "PROMOTED"
            ? "badge-green"
            : r.calibratedStatus === "COOLDOWN" || r.calibratedStatus === "DEMOTED"
              ? "badge-rose"
              : "badge-cyan";
        return `<span class="badge ${cls}">${escapeHtml(r.adapterId)}: ${r.accepted}/${r.totalJudged} (${Math.round(r.acceptanceRate * 100)}%) · ${r.calibratedStatus}</span>`;
      })
      .join("");
  } else {
    scEl.innerHTML = "";
  }
}

document.getElementById("btn-autopilot")?.addEventListener("click", async () => {
  const running = Boolean(state.status?.autopilot?.running);
  try {
    if (running) {
      await api("/api/autopilot/stop", { method: "POST" });
      showBanner("Catalyst-Clock Sniper Autopilot stopped.", "warn");
    } else {
      await api("/api/autopilot/start", {
        method: "POST",
        body: JSON.stringify({ intervalMinutes: 15, maxSubmitPerCycle: 2, runImmediately: true }),
      });
      showBanner(
        "Catalyst-Clock Sniper Autopilot STARTED! Background 15m loop + polls 5s after each completed burst cycle (cycle time varies) + EV_nats ranker + 2/5 burst slot reserve active.",
        "ok",
      );
    }
    await refreshAll();
  } catch (err) {
    showBanner(err.message, "err");
  }
});

// ── Initial Load ──────────────────────────────────────────────────────────
async function refreshAll() {
  const [statusData, marketsData, candsData, subsData, telData] = await Promise.all([
    api("/api/status"),
    api("/api/markets"),
    api("/api/candidates"),
    api("/api/submissions").catch(() => ({ data: { items: [] } })),
    api("/api/telemetry"),
  ]);

  state.status = statusData;
  state.markets = marketsData.markets || [];
  state.entryStates = marketsData.entryStates || {};
  state.candidates = candsData.candidates || [];
  state.submissions = subsData.data?.items || [];
  state.telemetry = telData;

  document.getElementById("markets-source-note").textContent =
    marketsData.note ||
    `Source: ${marketsData.source} · ${state.markets.length} market(s) loaded.`;

  renderStatus();
  renderAutopilot();
  renderMarkets();
  renderCandidates();
  renderSubmissions();
  renderTelemetry();
}

refreshAll().catch((err) => showBanner(err.message, "err"));
