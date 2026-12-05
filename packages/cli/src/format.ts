import type { BudgetDecision, BudgetStateSnapshot } from "@quotawarden/core";
import type { AggregateReport } from "@quotawarden/store";

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function padRight(str: string, width: number): string {
  return str.length >= width ? str : str + " ".repeat(width - str.length);
}

function padLeft(str: string, width: number): string {
  return str.length >= width ? str : " ".repeat(width - str.length) + str;
}

export function renderTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  rightAlignCols: ReadonlySet<number> = new Set(),
): string {
  const widths = headers.map((h, col) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[col] ?? "";
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const formatRow = (cols: readonly string[]) =>
    cols
      .map((cell, idx) => {
        const w = widths[idx] ?? 0;
        return rightAlignCols.has(idx) ? padLeft(cell, w) : padRight(cell, w);
      })
      .join("  ");

  const divider = widths.map((w) => "-".repeat(w)).join("  ");
  return [formatRow(headers), divider, ...rows.map(formatRow)].join("\n");
}

export function formatAggregateReport(label: string, report: AggregateReport): string {
  const lines: string[] = [];
  lines.push(`QuotaWarden usage (${label}, grouped by ${report.groupBy})`);
  lines.push(`Note: USD figures are API-equivalent estimates, not provider bills.`);
  lines.push("");

  if (report.rows.length === 0) {
    lines.push("No usage events recorded in this period.");
    return lines.join("\n");
  }

  const headers = [
    report.groupBy.toUpperCase(),
    "EVENTS",
    "INPUT",
    "OUTPUT",
    "CACHE_RD",
    "CACHE_WR",
    "TOTAL_TOK",
    "EST_USD",
  ];

  const tableRows = report.rows.map((r) => [
    r.key,
    formatNumber(r.eventCount),
    formatNumber(r.inputTokens),
    formatNumber(r.outputTokens),
    formatNumber(r.cacheReadTokens),
    formatNumber(r.cacheWriteTokens),
    formatNumber(r.totalTokens),
    r.unpricedEvents > 0 && r.estimatedCostUsd === 0
      ? "unpriced"
      : `${formatUsd(r.estimatedCostUsd)}${r.unpricedEvents > 0 ? "*" : ""}`,
  ]);

  tableRows.push([
    "TOTAL",
    formatNumber(report.totals.eventCount),
    formatNumber(report.totals.inputTokens),
    formatNumber(report.totals.outputTokens),
    formatNumber(report.totals.cacheReadTokens),
    formatNumber(report.totals.cacheWriteTokens),
    formatNumber(report.totals.totalTokens),
    `${formatUsd(report.totals.estimatedCostUsd)} est.`,
  ]);

  lines.push(renderTable(headers, tableRows, new Set([1, 2, 3, 4, 5, 6, 7])));

  if (report.totals.unattributedEvents > 0) {
    lines.push(
      `\nUnattributed events: ${report.totals.unattributedEvents} (missing project metadata; kept in 'unattributed' bucket).`,
    );
  }
  if (report.totals.unpricedEvents > 0) {
    lines.push(
      `* Unpriced events: ${report.totals.unpricedEvents} (model not found in price tables; counted in tokens, excluded from USD total).`,
    );
  }

  return lines.join("\n");
}

function formatBudgetValue(d: BudgetDecision, value: number): string {
  return d.unit === "usd" ? `${formatUsd(value)} est.` : `${formatNumber(value)} tok`;
}

export function formatBudgetStatus(snapshot: BudgetStateSnapshot): string {
  const lines: string[] = [];
  const pauseNote = snapshot.paused
    ? ` [PAUSED${snapshot.pauseUntil ? ` until ${snapshot.pauseUntil}` : ""}${snapshot.pauseReason ? `: ${snapshot.pauseReason}` : ""}]`
    : "";

  lines.push(`QuotaWarden budget status: ${snapshot.overallStatus.toUpperCase()}${pauseNote}`);
  lines.push(`Snapshot updated: ${snapshot.generatedAt}`);
  lines.push("");

  if (snapshot.decisions.length === 0) {
    lines.push(
      "No budget rules configured. Run `quotawarden init` to create a starter policy.yaml.",
    );
    return lines.join("\n");
  }

  const headers = ["BUDGET", "WINDOW", "STATUS", "CURRENT", "LIMIT", "USED%"];
  const rows = snapshot.decisions.map((d) => [
    d.budgetName,
    d.window,
    d.status.toUpperCase(),
    formatBudgetValue(d, d.current),
    formatBudgetValue(d, d.limit),
    `${Math.round(d.ratio * 100)}%`,
  ]);

  lines.push(renderTable(headers, rows, new Set([3, 4, 5])));

  const reasons = snapshot.decisions.filter((d) => d.reason).map((d) => d.reason as string);
  if (reasons.length > 0) {
    lines.push("");
    for (const r of reasons) {
      lines.push(`! ${r}`);
    }
  }

  return lines.join("\n");
}
