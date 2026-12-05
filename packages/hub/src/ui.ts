export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>QuotaWarden Hub</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0d1117;
      --surface: #161b22;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --ok: #3fb950;
      --warn: #d29922;
      --block: #f85149;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f8fa;
        --surface: #ffffff;
        --border: #d0d7de;
        --text: #1f2328;
        --muted: #656d76;
        --accent: #0969da;
        --ok: #1a7f37;
        --warn: #9a6700;
        --block: #cf222e;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 48px; }
    header {
      display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;
      margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 16px;
    }
    h1 { margin: 0; font-size: 1.35rem; letter-spacing: -0.02em; }
    .subtitle { color: var(--muted); font-size: 0.85rem; margin-top: 2px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; font-weight: 600; font-size: 0.78rem; text-transform: uppercase;
      border: 1px solid var(--border);
    }
    .badge.allow { color: var(--ok); border-color: var(--ok); }
    .badge.warn { color: var(--warn); border-color: var(--warn); }
    .badge.block { color: var(--block); border-color: var(--block); }
    .badge.paused { color: var(--accent); border-color: var(--accent); }
    button, select {
      background: var(--surface); color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 6px 10px; font-size: 0.85rem; cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    .cards {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px; margin-bottom: 20px;
    }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px;
    }
    .card .label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .card .value { font-size: 1.45rem; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .card .hint { color: var(--muted); font-size: 0.78rem; margin-top: 4px; }
    section {
      background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
      padding: 16px; margin-bottom: 18px;
    }
    section h2 { margin: 0 0 12px; font-size: 1rem; display: flex; justify-content: space-between; align-items: center; }
    .budget-row { margin-bottom: 12px; }
    .budget-row:last-child { margin-bottom: 0; }
    .budget-head { display: flex; justify-content: space-between; font-size: 0.86rem; margin-bottom: 4px; }
    .bar-bg { height: 8px; background: var(--bg); border-radius: 999px; overflow: hidden; border: 1px solid var(--border); }
    .bar-fill { height: 100%; border-radius: 999px; transition: width 0.2s ease; }
    .bar-fill.allow { background: var(--ok); }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.block { background: var(--block); }
    table { width: 100%; border-collapse: collapse; font-size: 0.86rem; font-variant-numeric: tabular-nums; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 0.76rem; text-transform: uppercase; }
    td.num, th.num { text-align: right; }
    tfoot td { font-weight: 700; border-top: 2px solid var(--border); border-bottom: none; }
    .notice { font-size: 0.82rem; color: var(--muted); margin-top: 10px; }
    .empty { color: var(--muted); font-size: 0.88rem; padding: 12px 0; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>QuotaWarden Hub</h1>
        <div class="subtitle">Multi-machine AI agent spend &amp; quota guard — USD figures are API-equivalent estimates, not bills.</div>
      </div>
      <div class="controls">
        <span id="statusBadge" class="badge allow">LOADING</span>
        <button id="pauseBtn" type="button">Pause 1h</button>
        <button id="resumeBtn" type="button" style="display:none">Resume</button>
        <button id="csvBtn" type="button">Export CSV</button>
        <button id="refreshBtn" type="button">Refresh</button>
      </div>
    </header>

    <div class="cards">
      <div class="card">
        <div class="label">Estimated Spend</div>
        <div class="value" id="kpiCost">$0.00</div>
        <div class="hint" id="kpiCostHint">API-equivalent estimate</div>
      </div>
      <div class="card">
        <div class="label">Total Tokens</div>
        <div class="value" id="kpiTokens">0</div>
        <div class="hint" id="kpiEvents">0 events</div>
      </div>
      <div class="card">
        <div class="label">Cache Read Share</div>
        <div class="value" id="kpiCache">0%</div>
        <div class="hint">Of total tokens</div>
      </div>
      <div class="card">
        <div class="label">Accounting Transparency</div>
        <div class="value" id="kpiHonest">100%</div>
        <div class="hint" id="kpiHonestHint">Attributed &amp; priced</div>
      </div>
    </div>

    <section>
      <h2>
        <span>Budgets</span>
        <span id="snapshotTime" class="subtitle"></span>
      </h2>
      <div id="budgetsBox" class="empty">Loading budgets...</div>
    </section>

    <section>
      <h2>
        <span>Usage Breakdown</span>
        <span class="controls">
          <select id="periodSel">
            <option value="today">Today</option>
            <option value="week" selected>This Week</option>
            <option value="all">All Time</option>
          </select>
          <select id="groupSel">
            <option value="project" selected>By Project</option>
            <option value="machine">By Machine</option>
            <option value="model">By Model</option>
            <option value="harness">By Harness</option>
            <option value="session">By Session</option>
          </select>
        </span>
      </h2>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr>
              <th id="groupHeader">PROJECT</th>
              <th class="num">Events</th>
              <th class="num">Input</th>
              <th class="num">Output</th>
              <th class="num">Cache Read</th>
              <th class="num">Cache Write</th>
              <th class="num">Total Tokens</th>
              <th class="num">Est. USD</th>
            </tr>
          </thead>
          <tbody id="usageBody"></tbody>
          <tfoot id="usageFoot"></tfoot>
        </table>
      </div>
      <div id="usageNotices" class="notice"></div>
    </section>
  </div>

  <script>
    const fmtNum = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
    const fmtUsd = (n) => "$" + Number(n || 0).toFixed(2);
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

    async function fetchJson(url, opts) {
      const res = await fetch(url, opts);
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    }

    async function load() {
      const period = document.getElementById("periodSel").value;
      const groupBy = document.getElementById("groupSel").value;
      document.getElementById("groupHeader").textContent = groupBy.toUpperCase();

      const [summary, state] = await Promise.all([
        fetchJson("/v1/usage/summary?period=" + encodeURIComponent(period) + "&by=" + encodeURIComponent(groupBy)),
        fetchJson("/v1/budget-state"),
      ]);

      // Status badge & pause controls
      const badge = document.getElementById("statusBadge");
      const pauseBtn = document.getElementById("pauseBtn");
      const resumeBtn = document.getElementById("resumeBtn");
      if (state.paused) {
        badge.className = "badge paused";
        badge.textContent = "PAUSED (" + state.overallStatus.toUpperCase() + ")";
        pauseBtn.style.display = "none";
        resumeBtn.style.display = "";
      } else {
        badge.className = "badge " + state.overallStatus;
        badge.textContent = state.overallStatus.toUpperCase();
        pauseBtn.style.display = "";
        resumeBtn.style.display = "none";
      }

      document.getElementById("snapshotTime").textContent = "Updated " + new Date(state.generatedAt).toLocaleTimeString();

      // KPIs
      const t = summary.totals;
      const allUnpriced = t.eventCount > 0 && t.unpricedEvents === t.eventCount && t.estimatedCostUsd === 0;
      document.getElementById("kpiCost").textContent = allUnpriced ? "Unpriced" : fmtUsd(t.estimatedCostUsd) + " est.";
      document.getElementById("kpiCostHint").textContent = allUnpriced
        ? fmtNum(t.unpricedEvents) + " event(s) — add model rates in ~/.quotawarden/prices/"
        : t.unpricedEvents > 0
          ? t.unpricedEvents + " unpriced event(s)"
          : "API-equivalent estimate";
      document.getElementById("kpiTokens").textContent = fmtNum(t.totalTokens);
      document.getElementById("kpiEvents").textContent = fmtNum(t.eventCount) + " events (" + period + ")";
      const cachePct = t.totalTokens > 0 ? Math.round((t.cacheReadTokens / t.totalTokens) * 100) : 0;
      document.getElementById("kpiCache").textContent = cachePct + "%";
      const attributedPct = t.eventCount > 0 ? Math.round(((t.eventCount - t.unattributedEvents) / t.eventCount) * 100) : 100;
      document.getElementById("kpiHonest").textContent = attributedPct + "%";
      document.getElementById("kpiHonestHint").textContent = t.unattributedEvents > 0 ? t.unattributedEvents + " unattributed" : "All attributed";

      // Budgets
      const bBox = document.getElementById("budgetsBox");
      if (!state.decisions || state.decisions.length === 0) {
        bBox.innerHTML = '<div class="empty">No budget rules configured in policy.yaml.</div>';
      } else {
        bBox.innerHTML = state.decisions.map((d) => {
          const pct = Math.min(100, Math.round(d.ratio * 100));
          const cur = d.unit === "usd" ? fmtUsd(d.current) + " est." : fmtNum(d.current) + " tok";
          const lim = d.unit === "usd" ? fmtUsd(d.limit) + " est." : fmtNum(d.limit) + " tok";
          return '<div class="budget-row">' +
            '<div class="budget-head"><strong>' + esc(d.budgetName) + ' <span class="subtitle">(' + esc(d.window) + ')</span></strong>' +
            '<span>' + esc(cur) + ' / ' + esc(lim) + ' (' + Math.round(d.ratio * 100) + '%) — ' + esc(d.status.toUpperCase()) + '</span></div>' +
            '<div class="bar-bg"><div class="bar-fill ' + esc(d.status) + '" style="width:' + pct + '%"></div></div>' +
            '</div>';
        }).join("");
      }

      // Usage table
      const tbody = document.getElementById("usageBody");
      const tfoot = document.getElementById("usageFoot");
      if (summary.rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="empty">No usage events in this period.</td></tr>';
        tfoot.innerHTML = "";
      } else {
        tbody.innerHTML = summary.rows.map((r) => {
          const costCell = r.unpricedEvents > 0 && r.estimatedCostUsd === 0
            ? "unpriced"
            : fmtUsd(r.estimatedCostUsd) + (r.unpricedEvents > 0 ? "*" : "");
          return "<tr>" +
            "<td>" + esc(r.key) + "</td>" +
            '<td class="num">' + fmtNum(r.eventCount) + "</td>" +
            '<td class="num">' + fmtNum(r.inputTokens) + "</td>" +
            '<td class="num">' + fmtNum(r.outputTokens) + "</td>" +
            '<td class="num">' + fmtNum(r.cacheReadTokens) + "</td>" +
            '<td class="num">' + fmtNum(r.cacheWriteTokens) + "</td>" +
            '<td class="num">' + fmtNum(r.totalTokens) + "</td>" +
            '<td class="num">' + esc(costCell) + "</td>" +
            "</tr>";
        }).join("");
        tfoot.innerHTML = "<tr>" +
          "<td>TOTAL</td>" +
          '<td class="num">' + fmtNum(t.eventCount) + "</td>" +
          '<td class="num">' + fmtNum(t.inputTokens) + "</td>" +
          '<td class="num">' + fmtNum(t.outputTokens) + "</td>" +
          '<td class="num">' + fmtNum(t.cacheReadTokens) + "</td>" +
          '<td class="num">' + fmtNum(t.cacheWriteTokens) + "</td>" +
          '<td class="num">' + fmtNum(t.totalTokens) + "</td>" +
          '<td class="num">' + fmtUsd(t.estimatedCostUsd) + " est.</td>" +
          "</tr>";
      }

      const notices = [];
      if (t.unattributedEvents > 0) notices.push(t.unattributedEvents + " event(s) had missing project metadata and are kept in the 'unattributed' bucket.");
      if (t.unpricedEvents > 0) notices.push("* " + t.unpricedEvents + " event(s) used models not in the price table (counted in tokens, excluded from USD total).");
      document.getElementById("usageNotices").textContent = notices.join(" ");
    }

    document.getElementById("periodSel").addEventListener("change", load);
    document.getElementById("groupSel").addEventListener("change", load);
    document.getElementById("refreshBtn").addEventListener("click", load);
    document.getElementById("csvBtn").addEventListener("click", () => {
      const period = document.getElementById("periodSel").value;
      window.location.href = "/v1/usage/export.csv?period=" + encodeURIComponent(period);
    });
    document.getElementById("pauseBtn").addEventListener("click", async () => {
      await fetchJson("/v1/control/pause", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ durationMs: 3600000, reason: "Paused from Hub UI" }),
      });
      await load();
    });
    document.getElementById("resumeBtn").addEventListener("click", async () => {
      await fetchJson("/v1/control/resume", { method: "POST" });
      await load();
    });

    load().catch((err) => {
      document.getElementById("budgetsBox").textContent = "Failed to load hub data: " + err.message;
    });
  </script>
</body>
</html>`;
}
