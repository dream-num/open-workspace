import type { Locale } from "@open-workspace/client-core/i18n";
import { editorial, priorities } from "./sheet-planning";
import { checkIn, meetings } from "./sheet-time";
import { event, reconcile, wallet } from "./sheet-costs";
import { construction, reorder, stock } from "./sheet-inventory";
import { project, shifts } from "./sheet-schedules";
import { hiring, receivables } from "./sheet-ledgers";
import { campaigns, conversion } from "./sheet-marketing";
import { annual, business } from "./sheet-budgets";
import { integer, percent, sheetLayout } from "./sheet-layout";

export function sheetStarter(id: string, locale: Locale) {
  switch (id) {
    case "target": return sales(locale);
    case "cashflow": return cashflow(locale);
    case "year": return annual(locale);
    case "profit": return business(locale);
    case "ads": return campaigns(locale);
    case "funnel": return conversion(locale);
    case "aging": return receivables(locale);
    case "hiring": return hiring(locale);
    case "event": return event(locale);
    case "stock": return stock(locale);
    case "reconcile": return reconcile(locale);
    case "timeline": return project(locale);
    case "editorial": return editorial(locale);
    case "meetings": return meetings(locale);
    case "matrix": return priorities(locale);
    case "pulse": return checkIn(locale);
    case "wallet": return wallet(locale);
    case "shifts": return shifts(locale);
    case "reorder": return reorder(locale);
    case "buildcost": return construction(locale);
  }
}

function sales(locale: Locale) {
  const ink = "#392016", orange = "#ff6629", light = "#fff1df", rust = "#943407";
  const grid = sheetLayout(locale, "USD", orange, [18, 130, 124, 124, 124, 124, 124, 124, 124, 18]);
  const { text, put, stat, rowHeight, heading, month, charts } = grid;
  const quota = text("quota", "Target");
  const actual = text("actual", "Actual");
  const rate = text("attainment", "Attainment");
  const variance = text("variance", "Variance");
  const teams = [text("north", "North"), text("central", "Central"), text("south", "South")];
  rowHeight(1, 16);
  rowHeight(2, 52);
  put(2, 2, text("salesTitle", "Sales performance"), { fill: orange, color: ink, size: 21, bold: true, align: "left" }, 5);
  put(2, 7, "2026    /    USD", { fill: ink, color: light, bold: true, size: 12, align: "right" }, 3);
  rowHeight(3, 8);
  stat(4, 2, actual, "=SUM(D17:D28)", ink, "#ffffff");
  stat(4, 4, quota, "=SUM(C17:C28)", light, ink);
  stat(4, 6, variance, "=B5-D5", "#ffe0b6", ink);
  stat(4, 8, rate, '=IFERROR(B5/D5,"")', "#ffbe72", ink, percent);
  rowHeight(6, 12);
  put(7, 2, text("targetChart", "01    /    Monthly revenue vs. target"), { fill: light, color: rust, bold: true, align: "left" }, 5);
  put(7, 7, text("teamShare", "02    /    Regional contribution"), { fill: ink, color: "#ffffff", bold: true, align: "left" }, 3);
  for (let row = 8; row <= 14; row++) rowHeight(row, 34);
  charts.push({ type: "Column", range: "B16:D28", position: "B8", width: 624, height: 236, fields: [1, 2], colors: ["#ffbe72", orange], legend: true });
  teams.forEach((_, i) => {
    const row = 8 + 2 * i;
    const col = ["E", "F", "G"][i];
    put(row, 7, `=${col}16`, { fill: light, color: ink, align: "left", bold: true });
    put(row, 8, `=SUM(${col}17:${col}28)`, { fill: light, color: ink, bold: true, format: integer });
    put(row, 9, `=IFERROR(H${row}/B5,"")`, { fill: light, color: rust, bold: true, format: percent });
    put(row + 1, 7, `=REPT("▰",ROUND(MAX(0,MIN(1,N(I${row})))*24,0))`, { fill: light, color: orange, align: "left", size: 11 }, 3);
  });
  put(14, 7, text("salesNote", "Enter targets and sales by region below."), { fill: "#ffe0b6", color: ink, align: "left" }, 3);
  rowHeight(15, 12);
  heading(16, [text("month", "Month"), quota, actual, ...teams, variance, rate], ink);
  const values = [
    [71000, 31000, 18200, 15500], [78000, 34000, 24000, 22000], [86000, 41200, 27500, 22800],
    [80500, 33000, 25100, 19000], [94000, 40800, 28300, 19900], [97500, 49000, 34100, 29200],
    [108000, 46500, 30500, 25000], [101000, 51100, 36600, 25600], [126000, 58100, 42100, 34200],
    [129000, 63000, 43800, 29300], [138000, 71700, 46400, 39700], [166000, 80900, 52600, 45200],
  ];
  values.forEach(([target, ...regions], i) => {
    const row = i + 17;
    const fill = i % 2 ? "#fff9f2" : "#ffffff";
    put(row, 2, month(i), { fill, color: ink, bold: true, align: "left" });
    put(row, 3, target, { fill, format: integer });
    put(row, 4, `=SUM(E${row}:G${row})`, { fill: light, color: rust, bold: true, format: integer });
    regions.forEach((v, j) => put(row, j + 5, v, { fill, format: integer }));
    put(row, 8, `=D${row}-C${row}`, { fill, format: integer });
    put(row, 9, `=IFERROR(D${row}/C${row},"")`, { fill: light, color: rust, bold: true, format: percent });
  });
  return grid;
}

function cashflow(locale: Locale) {
  const ink = "#112f67", blue = "#2158d8", ice = "#e7f1ff", mist = "#f2f6fb";
  const grid = sheetLayout(locale, "USD", blue, [18, 128, 134, 126, 118, 118, 124, 134, 128, 18]);
  const { text, put, stat, rowHeight, heading, month, charts } = grid;
  const settled = text("settled", "Settled");
  const outlook = text("outlook", "Forecast");
  const opening = text("opening", "Opening balance");
  const close = text("closing", "Closing balance");
  rowHeight(1, 14);
  rowHeight(2, 46);
  put(2, 2, text("cashTitle", "Cash flow   /   2026"), { fill: ink, color: "#ffffff", bold: true, size: 20, align: "left" }, 5);
  put(2, 7, text("cashUnit", "USD    ·    6 months projected"), { fill: blue, color: "#ffffff", bold: true, align: "right" }, 3);
  rowHeight(3, 10);
  stat(4, 2, opening, "=I15", ice, ink);
  stat(6, 2, text("june", "June balance"), "=C20", "#caddff", ink);
  stat(8, 2, text("dec", "December forecast"), "=C26", blue, "#ffffff");
  stat(10, 2, text("floor", "Lowest projected balance"), "=MIN(C21:C26)", ink, "#ffffff");
  put(4, 4, text("liquidity", "Cash on hand    /    Month end"), { fill: mist, color: ink, bold: true, align: "left" }, 6);
  charts.push({ type: "Area", range: "B14:C26", position: "D5", width: 746, height: 250, colors: [blue], background: mist });
  rowHeight(12, 10);
  put(13, 2, text("cashHint", "Edit receipts and expenses below. July to December use estimates. Set the opening balance in I15."), { fill: ice, color: ink, align: "left" }, 8);
  heading(14, [text("month", "Month"), close, text("receipts", "Receipts"), text("payroll", "Payroll"), text("ops", "Operating"), text("net", "Net flow"), text("basis", "Basis"), opening], ink);
  const flows = [
    [54000, 24600, 17800], [46200, 26400, 21200], [51000, 28400, 32200], [74000, 29600, 21300],
    [91000, 30800, 27600], [63300, 32300, 28000], [45800, 34300, 32200], [44200, 36100, 22400],
    [70700, 36400, 31200], [85700, 38200, 24300], [105000, 41900, 27300], [93200, 43800, 31500],
  ];
  flows.forEach((values, i) => {
    const row = 15 + i;
    const fill = i % 2 ? mist : "#ffffff";
    put(row, 2, month(i), { fill, color: ink, align: "left", bold: true });
    put(row, 3, `=I${row}+G${row}`, { fill: ice, color: blue, format: integer, bold: true });
    values.forEach((v, j) => put(row, j + 4, v, { fill, format: integer }));
    put(row, 7, `=D${row}-E${row}-F${row}`, { fill, color: ink, format: integer });
    put(row, 8, i < 6 ? settled : outlook, { fill: i < 6 ? ice : "#ffefd4", color: i < 6 ? ink : "#8a450b", bold: true });
    put(row, 9, i ? `=C${row - 1}` : 37600, { fill: i ? fill : "#fff3d7", color: ink, format: integer });
  });
  return grid;
}
