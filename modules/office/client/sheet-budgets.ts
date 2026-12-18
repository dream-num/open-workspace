import type { Locale } from "@open-workspace/client-core/i18n";
import { integer, percent, sheetLayout } from "./sheet-layout";

export function annual(locale: Locale) {
  const blue = "#154272", wheat = "#e6b45c", sky = "#e6f2f9", oat = "#fff1d4";
  const grid = sheetLayout(locale, "2026", blue, [18, 135, 132, 132, 132, 127, 127, 127, 127, 18]);
  const { text, put, stat, heading, band, table, rowHeight, month, charts } = grid;
  const income = text("income", "Income");
  const spent = text("expenses", "Expenses");
  const savings = text("savings", "Savings");
  const rate = text("saveRate", "Savings rate");
  rowHeight(1, 16);
  rowHeight(2, 50);
  band(2, 2, 2, "2026", wheat, blue, 23);
  band(2, 4, 4, text("annual", "Annual household ledger"), blue, "#ffffff", 19);
  band(2, 8, 2, "USD    /    01 — 12", sky, blue);
  rowHeight(3, 10);
  stat(4, 2, income, "=SUM(C17:C28)", sky, blue);
  stat(4, 4, spent, "=SUM(D17:D28)", oat, blue);
  stat(4, 6, savings, "=B5-D5", blue, "#ffffff");
  stat(4, 8, rate, '=IFERROR(F5/B5,"")', wheat, blue, percent);
  rowHeight(6, 12);
  band(7, 2, 5, text("inOut", "In and out by month"), blue);
  band(7, 7, 3, text("spendingMix", "Spending mix"), wheat, blue);
  for (let row = 8; row <= 14; row++) rowHeight(row, 35);
  charts.push(
    { type: "Column", range: "B16:D28", position: "B8", width: 654, height: 243, fields: [1, 2], colors: [blue, wheat], legend: true },
    { type: "Donut", range: "B31:C34", position: "G8", width: 378, height: 243, colors: [blue, wheat, "#65afbd"], legend: true },
  );
  rowHeight(15, 10);
  const categories = [text("home", "Housing"), text("daily", "Essentials"), text("leisure", "Leisure")];
  heading(16, [text("month", "Month"), income, spent, savings, rate, ...categories], blue);
  const pay = [6300, 6900, 6200, 6400, 7500, 6800, 7300, 7300, 8200, 7900, 8100, 9600];
  const daily = [1820, 1260, 1350, 1680, 1740, 1820, 1570, 1340, 1590, 1390, 1450, 1630];
  const trips = [440, 360, 560, 990, 260, 580, 1050, 860, 440, 640, 460, 1280];
  pay.forEach((value, i) => {
    const r = 17 + i;
    table(r, [month(i), value, `=SUM(G${r}:I${r})`, `=C${r}-D${r}`, `=IFERROR(E${r}/C${r},"")`, 2100, daily[i], trips[i]], "#f5f9fb", {
      4: { fill: oat }, 5: { fill: sky, color: blue, bold: true }, 6: { fill: sky, color: blue, format: percent },
    });
  });
  heading(31, [text("category", "Category"), spent], blue);
  categories.forEach((label, i) => {
    const col = ["G", "H", "I"][i];
    put(i + 32, 2, label, { fill: sky, align: "left" });
    put(i + 32, 3, `=SUM(${col}17:${col}28)`, { fill: oat, format: integer });
  });
  return grid;
}

export function business(locale: Locale) {
  const ink = "#252522", gold = "#f9c626", pale = "#fff4c4", fog = "#f5f5f1";
  const grid = sheetLayout(locale, "P&L", gold, [18, 132, 130, 130, 130, 130, 130, 130, 130, 18]);
  const { text, put, stat, band, table, heading, rowHeight, month, charts } = grid;
  const income = text("revenue", "Revenue");
  const profit = text("profit", "Profit");
  const margin = text("margin", "Margin");
  const costs = text("costs", "Total costs");
  rowHeight(1, 16);
  rowHeight(2, 47);
  band(2, 2, 6, text("operating", "Studio operating budget"), gold, ink, 20);
  band(2, 8, 2, "2026    /    USD", ink, gold, 13);
  rowHeight(3, 10);
  band(4, 2, 6, text("profitTrend", "Profit by month"), ink, gold);
  charts.push({ type: "Area", range: "B14:C26", position: "B5", width: 780, height: 210, colors: ["#c68800"] });
  stat(4, 8, profit, "=SUM(C15:C26)", gold, ink);
  stat(6, 8, margin, '=IFERROR(H5/SUM(D15:D26),"")', ink, "#ffffff", percent);
  stat(8, 8, text("bestProfit", "Peak monthly profit"), "=MAX(C15:C26)", pale, ink);
  rowHeight(10, 30);
  rowHeight(11, 12);
  band(12, 2, 2, text("yearTotal", "Full year"), gold, ink);
  [income, costs, text("payroll", "Payroll")].forEach((label, i) => {
    const col = ["D", "E", "F"][i];
    put(12, 4 + i * 2, label, { fill: gold, color: ink, bold: true });
    put(12, 5 + i * 2, `=SUM(${col}15:${col}26)`, { fill: pale, color: ink, bold: true, format: integer });
  });
  rowHeight(13, 10);
  heading(14, [text("month", "Month"), profit, income, costs, text("payroll", "Payroll"), text("rent", "Rent"), text("supplies", "Supplies"), margin], ink);
  const sales = [38000, 42000, 49600, 37200, 41600, 50200, 63100, 55200, 57300, 62500, 67700, 77500];
  const goods = [8700, 9600, 11700, 9300, 11200, 9500, 16300, 15500, 14000, 15100, 16800, 19200];
  sales.forEach((value, i) => {
    const r = i + 15;
    table(r, [month(i), `=D${r}-E${r}`, value, `=SUM(F${r}:H${r})`, i < 6 ? 22400 : 26900, 5200, goods[i], `=IFERROR(C${r}/D${r},"")`], fog, {
      3: { fill: pale, color: ink, bold: true }, 5: { fill: "#e8e8df" }, 9: { format: percent, bold: true },
    });
  });
  return grid;
}
