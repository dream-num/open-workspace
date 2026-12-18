import { integer, percent, sheetLayout } from "./sheet-layout";

export function receivables() {
  const ink = "#113756", navy = "#174f79", amber = "#ffaf38", peach = "#fff1df", pale = "#e7f1fa";
  const grid = sheetLayout("USD", amber, [18, 171, 124, 124, 124, 120, 116, 128, 128, 18]);
  const { put, rowHeight, stat, band, heading, table, charts } = grid;
  const unpaid = "Balance";
  const overdue = "Overdue";
  rowHeight(1, 16);
  rowHeight(2, 46);
  band(2, 2, 5, "Accounts receivable    /    USD", ink, "#ffffff", 19);
  band(2, 7, 1, "As of", pale, ink);
  put(2, 8, "=DATE(2026,6,30)", { fill: amber, color: ink, size: 14, bold: true, format: "yyyy-mm-dd" }, 2);
  rowHeight(3, 10);
  stat(4, 2, unpaid, "=SUM(C17:C26)", pale, ink);
  stat(4, 4, overdue, '=SUMIF(H17:H26,">0",C17:C26)', peach, ink);
  stat(4, 6, "Over 30 days", '=SUMIF(H17:H26,">30",C17:C26)', amber, ink);
  stat(4, 8, "Over 90 days", '=SUMIF(H17:H26,">90",C17:C26)', ink, "#ffffff");
  rowHeight(6, 12);
  band(7, 2, 4, "Outstanding by client", peach, ink);
  band(7, 6, 4, "Balance by age", pale, ink);
  for (let row = 8; row <= 14; row++) rowHeight(row, 35);
  charts.push(
    { type: "Bar", range: "B16:C26", position: "B8", width: 540, height: 243, colors: ["#ec941a"] },
    { type: "Donut", range: "B29:C33", position: "F8", width: 489, height: 243, legend: true, colors: [navy, "#58a8ca", amber, "#d2633c"] },
  );
  rowHeight(15, 12);
  heading(16, ["Client", unpaid, "Invoice", "Billed",
    "Paid", "Due", "Days late", "Collected"], ink);
  const clients = ["Atelier 12", "Linden", "Estuary", "Kin & Co", "Folium", "Planar", "Mica", "North Pier", "Saltworks", "Loom"];
  const payments = [
    [35600, 4000, 3, 19], [25400, 2900, 5, 10], [22900, 2200, 6, 14], [19400, 3100, 7, 10], [16300, 3600, 6, 30],
    [14800, 3900, 4, 15], [17400, 8900, 2, 28], [9900, 2100, 7, 12], [14300, 9400, 6, 9], [7200, 7200, 5, 29],
  ];
  payments.forEach(([billed, paid, month, day], i) => {
    const r = i + 17;
    table(r, [clients[i], `=MAX(0,E${r}-F${r})`, `IV-${1630 + i}`, billed, paid, `=DATE(2026,${month},${day})`,
      `=IF(OR(C${r}=0,G${r}="",$H$2=""),"",MAX(0,$H$2-G${r}))`, `=IFERROR(F${r}/E${r},"")`], "#f4f9fc", {
      3: { fill: peach, color: "#934406", bold: true }, 7: { format: "yyyy-mm-dd" }, 8: { fill: pale, color: navy, bold: true }, 9: { format: percent },
    });
  });
  heading(29, ["Age in days", unpaid], navy);
  const bins = ["Current", "1 — 30", "31 — 90", "91 +"];
  ["=B5-D5", "=D5-F5", "=F5-H5", "=H5"].forEach((formula, i) => {
    put(30 + i, 2, bins[i], { fill: pale, color: ink, align: "left" });
    put(30 + i, 3, formula, { fill: peach, color: ink, format: integer });
  });
  return grid;
}

export function hiring() {
  const ink = "#1c1c20", yellow = "#ffce21", butter = "#fff5bf", mint = "#d4f5e8";
  const grid = sheetLayout("Q3", yellow, [18, 176, 124, 124, 124, 124, 124, 124, 124, 18]);
  const { band, put, rowHeight, heading, table, stat, charts } = grid;
  const steps = ["Applications", "Screened", "Interviewed", "Offers", "Accepted"];
  const offerRate = "Offer rate";
  const acceptRate = "Acceptance";
  rowHeight(1, 16);
  rowHeight(2, 48);
  band(2, 2, 6, "Hiring pipeline", ink, "#ffffff", 20);
  band(2, 8, 2, "Q3    /    2026", yellow, ink, 14);
  rowHeight(3, 10);
  stat(4, 2, steps[0], "=SUM(C17:C23)", yellow, ink);
  stat(4, 4, steps[4], "=SUM(G17:G23)", butter, ink);
  stat(4, 6, offerRate, '=IFERROR(SUM(F17:F23)/B5,"")', ink, yellow, percent);
  stat(4, 8, acceptRate, '=IFERROR(D5/SUM(F17:F23),"")', mint, ink, percent);
  rowHeight(6, 12);
  band(7, 2, 4, "Candidates by stage", ink);
  band(7, 6, 4, "Hires by source", ink);
  steps.forEach((step, i) => {
    const r = 9 + i, col = ["C", "D", "E", "F", "G"][i];
    put(r, 2, step, { color: ink, fill: butter, bold: true, align: "left" });
    put(r, 3, `=SUM(${col}17:${col}23)`, { fill: yellow, color: ink, size: 12, bold: true, format: integer });
    put(r, 4, `=IFERROR(REPT("■",MIN(18,ROUNDUP(C${r}/$C$9*18,0))),"")`, { fill: "#fffbe7", color: "#c78600", size: 10, align: "left" }, 2);
  });
  charts.push({ type: "Donut", range: "B16:G23", position: "F8", width: 493, height: 195, fields: [5], legend: true,
    colors: ["#129985", "#4e7bd7", "#ffbd18", "#fe7440", "#37375a", "#a069a7", "#6fbad3"] });
  rowHeight(15, 12);
  heading(16, ["Channel", ...steps, offerRate, acceptRate], ink);
  const sources = ["Referrals", "Careers page", "Campus",
    "Agencies", "Job boards", "Social", "Events"];
  const counts = [[155, 92, 46, 19, 16], [241, 90, 32, 12, 9], [231, 103, 38, 16, 11], [74, 55, 33, 9, 6],
    [163, 68, 27, 11, 7], [82, 32, 18, 8, 3], [56, 27, 9, 4, 2]];
  counts.forEach((values, i) => {
    const r = i + 17;
    table(r, [sources[i], ...values, `=IFERROR(F${r}/C${r},"")`, `=IFERROR(G${r}/F${r},"")`], "#f7f7f5", {
      7: { fill: butter, color: ink, bold: true }, 8: { format: percent }, 9: { fill: mint, format: percent, bold: true },
    });
  });
  return grid;
}
