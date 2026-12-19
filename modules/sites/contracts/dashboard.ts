/**
 * A dashboard reads one list binding. Column roles are positional in the binding, which preserves the chosen
 * headers even when a person moves columns in the sheet. The starter and the editor share the same sample.
 */
export const dashboards = ["growth", "revenue"] as const;
export type Dashboard = (typeof dashboards)[number];

export const dashboardScript = (dashboard: Dashboard) => `${dashboard}-dashboard.js`;

export const sampleColumns = {
  growth: ["Day", "Channel", "Visits", "Activations"],
  revenue: ["Month", "Channel", "Sales", "Refunds"],
};

export function sampleRows(dashboard: Dashboard) {
  const channels = ["Direct", "Search", "Partners"];
  const rows: (string | number)[][] = [];
  const growth = dashboard === "growth";
  const totals = growth
    ? [1245, 1380, 2016, 1960, 1650, 2230, 2610, 2010, 2450, 2720, 2400, 3100, 3250, 2880, 2460, 2700, 3620, 3550, 4100, 3440, 3000, 3720, 4260, 3800, 4100, 4960, 4280, 3520, 4660, 5320]
    : [31820, 41210, 35600, 28640, 47120, 51040, 45540, 66830, 49970, 71270, 64820, 88420];
  for (const [index, total] of totals.entries()) {
    const period = (growth ? "2026-06-" : "2026-") + String(index + 1).padStart(2, "0");
    const first = Math.round(total * (0.42 + index % 5 * 0.03));
    const second = Math.round(total * (0.26 + index % 3 * 0.04));
    for (const [part, amount] of [first, second, total - first - second].entries()) {
      const rate = growth ? 0.32 + ((index + part) % 4) * 0.05 : 0.04 + ((index + part) % 5) * 0.012;
      rows.push([period, channels[part], amount, Math.round(amount * rate)]);
    }
  }
  return rows;
}
