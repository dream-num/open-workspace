import type { Locale } from "@open-workspace/client-core/i18n";
import { integer, percent, sheetLayout } from "./sheet-layout";

const widths = [18, 175, 120, 120, 120, 120, 120, 120, 120, 18];

export function event(locale: Locale) {
  const wine = "#722239", moss = "#414f22", leaf = "#e9eedc", paper = "#fff4ea";
  const grid = sheetLayout(locale, "USD", wine, widths);
  const { text, put, band, stat, rowHeight, heading, table, charts } = grid;
  const budget = text("budget", "Budget");
  const actual = text("actual", "Actual");
  const left = text("remaining", "Remaining");
  rowHeight(1, 14);
  rowHeight(2, 52);
  band(2, 2, 5, text("festival", "Autumn market    /    Event budget"), paper, wine, 19);
  band(2, 7, 3, text("costsHint", "USD     ·     Edit units and unit prices"), wine);
  rowHeight(3, 10);
  band(4, 2, 3, text("whereSpent", "Where the money went"), wine);
  band(4, 5, 3, text("estimate", "Budget and actual"), moss);
  charts.push(
    { type: "Donut", range: "B15:C22", position: "B5", width: 413, height: 239, legend: true,
      colors: [wine, moss, "#bf8758", "#98ac66", "#e2c195", "#bc6774", "#564c3b"] },
    { type: "Bar", range: "B15:D22", position: "E5", width: 358, height: 239, fields: [2, 1], colors: ["#a5b376", wine], legend: true },
  );
  rowHeight(5, 30);
  stat(6, 8, budget, "=SUM(D16:D22)", leaf, moss);
  stat(8, 8, actual, "=SUM(C16:C22)", paper, wine);
  stat(10, 8, left, "=H7-H9", wine, "#ffffff");
  rowHeight(12, 10);
  band(13, 2, 3, text("attendees", "Expected attendance"), leaf, moss);
  put(13, 5, 360, { fill: paper, color: wine, bold: true, format: integer });
  band(13, 6, 3, text("perGuest", "Actual cost per guest"), leaf, moss);
  put(13, 9, '=IFERROR(H9/E13,"")', { fill: paper, color: wine, bold: true, format: "#,##0.00" });
  rowHeight(14, 10);
  heading(15, [text("category", "Category"), actual, budget, text("units", "Units"), text("unitPrice", "Unit price"), left,
    text("share", "Share"), text("used", "Used")], moss);
  const lines = [text("venue", "Venue"), text("catering", "Catering"), text("lighting", "Lighting"),
    text("signs", "Signage"), text("security", "Security"), text("prints", "Print"), text("freight", "Transport")];
  const costs = [[4500, 2, 2120], [3600, 360, 9], [1600, 12, 146], [1200, 14, 68], [1300, 6, 180], [900, 400, 1.75], [850, 4, 195]];
  costs.forEach(([planned, units, price], i) => {
    const r = 16 + i;
    table(r, [lines[i], `=E${r}*F${r}`, planned, units, price, `=D${r}-C${r}`, `=IFERROR(C${r}/H$9,"")`, `=IFERROR(C${r}/D${r},"")`], "#f9faf5", {
      3: { fill: paper, color: wine, bold: true }, 6: { format: "#,##0.00" }, 7: { fill: leaf, color: moss },
      8: { format: percent }, 9: { format: percent, fill: paper, color: wine },
    });
  });
  return grid;
}

export function reconcile(locale: Locale) {
  const ink = "#183655", sky = "#d9edf6", salmon = "#ffe7df", red = "#81362d";
  const grid = sheetLayout(locale, "USD", ink, widths);
  const { text, band, stat, put, rowHeight, heading, table, charts } = grid;
  const planned = text("plannedPay", "Planned");
  const actual = text("paidOut", "Paid out");
  const diff = text("variance", "Variance");
  const colors = ["#216598", "#ed8e7b", "#8fc8d9", "#e8b967", "#5c6da5", "#8ba39f"];
  rowHeight(1, 14);
  rowHeight(2, 46);
  band(2, 2, 6, text("payments", "Monthly reconciliation"), ink, "#ffffff", 20);
  band(2, 8, 2, "2026.06    /    USD", sky, ink, 13);
  rowHeight(3, 10);
  stat(4, 2, planned, "=SUM(C17:C22)", sky, ink);
  stat(4, 4, actual, "=SUM(D17:D22)", salmon, red);
  stat(4, 6, diff, "=D5-B5", sky, ink);
  stat(4, 8, text("mismatch", "Unmatched lines"), '=COUNTIF(E17:E22,"<>0")', salmon, red);
  rowHeight(6, 12);
  band(7, 2, 4, text("planMix", "01    /    Planned payments"), sky, ink);
  band(7, 6, 4, text("paidMix", "02    /    Payments made"), salmon, red);
  for (let row = 8; row <= 14; row++) rowHeight(row, 35);
  charts.push(
    { type: "Donut", range: "B16:C22", position: "B8", width: 532, height: 243, colors, legend: true },
    { type: "Donut", range: "B16:D22", position: "F8", width: 477, height: 243, fields: [2], colors, legend: true },
  );
  rowHeight(15, 10);
  heading(16, [text("category", "Category"), planned, actual, diff, text("weight", "Plan share"), text("paidMixCol", "Actual share"),
    text("reference", "Reference"), text("match", "Check")], ink);
  const lines = [text("rent", "Rent"), text("software", "Software"), text("freight", "Transport"),
    text("supplies", "Supplies"), text("travel", "Travel"), text("insurance", "Insurance")];
  const payments = [[4100, 4100], [2750, 3420], [2100, 1940], [1580, 1580], [1870, 2440], [1260, 1260]];
  payments.forEach(([plan, paid], i) => {
    const r = i + 17;
    table(r, [lines[i], plan, paid, `=D${r}-C${r}`, `=IFERROR(C${r}/B$5,"")`, `=IFERROR(D${r}/D$5,"")`,
      `PV-${6021 + i}`, `=IF(E${r}=0,"✓","≠")`], "#f4f9fc", {
      3: { fill: sky, color: ink }, 4: { fill: salmon, color: red }, 5: { bold: true }, 6: { format: percent },
      7: { format: percent }, 9: { format: undefined, size: 14, bold: true, color: ink },
    });
  });
  put(24, 2, text("review", "✓  Amounts match      ≠  Review the payment against the receipt"), { fill: sky, color: ink, align: "left" }, 8);
  return grid;
}
export function wallet(locale: Locale) {
  const berry = "#773b52", lilac = "#ece8fb", rose = "#fae1e6", aqua = "#dcf0f4", mint = "#e3f2e5";
  const grid = sheetLayout(locale, "USD", berry, widths);
  const { text, band, stat, put, rowHeight, heading, table, charts } = grid;
  const income = text("income", "Income");
  const spend = text("expenses", "Expenses");
  const saved = text("savings", "Savings");
  rowHeight(1, 16);
  rowHeight(2, 52);
  band(2, 2, 6, text("wallet", "Where my money goes"), rose, berry, 21);
  band(2, 8, 2, "01    /    2026    ·    USD", berry);
  rowHeight(3, 12);
  stat(4, 2, income, "=SUM(C17:C23)", mint, "#305440");
  stat(4, 4, spend, "=SUM(E17:E23)", rose, berry);
  stat(4, 6, saved, "=SUM(G17:G23)", lilac, "#483c82");
  stat(4, 8, text("available", "Unallocated"), "=B5-D5-F5", aqua, "#1b5564");
  rowHeight(6, 10);
  band(7, 2, 4, text("actualSplit", "Monthly split"), lilac, "#483c82");
  band(7, 6, 4, text("guide", "Your savings goals"), aqua, "#1b5564");
  charts.push({ type: "Donut", range: "B26:C29", position: "B8", width: 533, height: 194, legend: true,
    colors: ["#d68799", "#8576cb", "#64afbb"] });
  const goals = [text("emergency", "Emergency"), text("travel", "Travel"), text("education", "Education")];
  goals.forEach((_, i) => {
    const row = 8 + i * 2;
    put(row, 6, `=F${i + 17}`, { fill: aqua, color: "#1b5564", bold: true });
    put(row, 7, `=G${i + 17}`, { fill: aqua, format: integer });
    put(row, 8, `=H${i + 17}`, { fill: aqua, format: integer });
    put(row, 9, `=I${i + 17}`, { fill: aqua, format: percent, color: "#483c82", bold: true });
    put(row + 1, 6, `=REPT("●",ROUND(MIN(1,MAX(0,N(I${row})))*28,0))`, { align: "left", color: "#558d98", size: 11 }, 4);
  });
  band(14, 6, 4, text("goalKey", "Goal    /    Saved    /    Target    /    Progress"), lilac, "#483c82", 10);
  rowHeight(15, 10);
  heading(16, [income, text("amount", "Amount"), spend, text("amount", "Amount"), saved, text("saved", "Saved"),
    text("quota", "Target"), text("progressCol", "Progress")], berry);
  const salaries = [text("salary", "Salary"), text("contract", "Contract"), text("interest", "Interest")];
  const items = [text("home", "Housing"), text("food", "Food"), text("freight", "Transport"), text("utility", "Utilities"),
    text("insurance", "Insurance"), text("leisure", "Leisure"), text("fitness", "Fitness")];
  items.forEach((label, i) => {
    const r = 17 + i;
    table(r, [salaries[i] ?? "", [5100, 680, 48][i] ?? "", label, [1690, 584, 182, 210, 154, 310, 115][i], goals[i] ?? "",
      [860, 420, 270][i] ?? "", [900, 650, 400][i] ?? "", `=IFERROR(G${r}/H${r},"")`], "#fff9fa", {
      2: { fill: mint }, 4: { fill: rose }, 6: { fill: lilac }, 8: { fill: aqua }, 9: { format: percent, color: berry },
    });
  });
  band(25, 2, 8, text("walletHint", "The ring shows expenses, savings and any money left. A negative balance means plans exceed income."), rose, berry, 10);
  heading(26, [text("category", "Category"), text("amount", "Amount")], berry);
  [spend, saved, text("available", "Unallocated")].forEach((label, i) => {
    put(27 + i, 2, label, { fill: lilac, align: "left" });
    put(27 + i, 3, ["=D5", "=F5", "=MAX(0,H5)"][i], { format: integer });
  });
  return grid;
}
