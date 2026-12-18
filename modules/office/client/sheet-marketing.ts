import type { Locale } from "@open-workspace/client-core/i18n";
import { integer, percent, sheetLayout } from "./sheet-layout";

const widths = [18, 159, 123, 123, 123, 123, 123, 123, 123, 18];

export function campaigns(locale: Locale) {
  const blue = "#113f69", teal = "#006551", pool = "#dbf6ee", sky = "#e2f2ff";
  const grid = sheetLayout(locale, "ROAS", teal, widths);
  const { text, stat, band, table, heading, rowHeight, charts } = grid;
  const plan = text("budget", "Budget");
  const spend = text("spend", "Spend");
  const orders = text("orders", "Orders");
  const revenue = text("revenue", "Revenue");
  rowHeight(1, 14);
  rowHeight(2, 49);
  band(2, 2, 6, text("campaigns", "Campaign performance"), blue, "#ffffff", 20);
  band(2, 8, 2, "Q3    /    USD", teal, "#ffffff", 13);
  rowHeight(3, 10);
  stat(4, 2, plan, "=SUM(C17:C24)", pool, teal);
  stat(4, 4, spend, "=SUM(D17:D24)", teal, "#ffffff");
  stat(4, 6, revenue, "=SUM(G17:G24)", blue, "#ffffff");
  stat(4, 8, text("return", "Return on ad spend"), '=IFERROR(F5/D5,"")', sky, blue, '0.00"×"');
  rowHeight(6, 12);
  band(7, 2, 4, text("spendChart", "01    /    Budget and spend"), pool, teal);
  band(7, 6, 4, text("orderChart", "02    /    Orders by channel"), sky, blue);
  for (let row = 8; row <= 14; row++) rowHeight(row, 35);
  charts.push(
    { type: "Column", range: "B16:D24", position: "B8", width: 525, height: 243, fields: [1, 2], colors: ["#91ca45", "#00ab88"], legend: true },
    { type: "Bar", range: "B16:F24", position: "F8", width: 489, height: 243, fields: [4], colors: ["#3383c9"] },
  );
  rowHeight(15, 12);
  heading(16, [text("channel", "Channel"), plan, spend, text("clicks", "Clicks"), orders, revenue, text("orderCost", "Cost / order"), "ROAS"], blue);
  const channels = [
    text("search", "Search"), text("social", "Social"), text("media", "Display"), text("video", "Video"),
    text("creators", "Creators"), text("email", "Email"), text("referrals", "Referrals"), text("events", "Events"),
  ];
  const data = [
    [24000, 21800, 30400, 1240, 109800], [31600, 28900, 47600, 1680, 143500], [15000, 13400, 18600, 460, 33000],
    [26500, 30200, 68000, 1670, 150200], [18700, 16400, 23800, 780, 56000], [8000, 5400, 19200, 610, 43500],
    [11500, 10500, 12300, 680, 57300], [17600, 16800, 8400, 530, 46700],
  ];
  data.forEach((values, i) => {
    const r = 17 + i;
    table(r, [channels[i], ...values, `=IFERROR(D${r}/F${r},"")`, `=IFERROR(G${r}/D${r},"")`], "#f5f9fc", {
      4: { fill: pool, color: teal }, 6: { fill: sky, color: blue }, 8: { format: "#,##0.00" },
      9: { fill: pool, color: teal, bold: true, format: '0.00"×"' },
    });
  });
  return grid;
}

export function conversion(locale: Locale) {
  const ink = "#102b49", lake = "#04549b", mint = "#cbf5f0";
  const grid = sheetLayout(locale, "USD", lake, widths);
  const { text, band, put, stat, table, rowHeight, heading, charts } = grid;
  const stages = [text("visits", "Visits"), text("cart", "Added to cart"), text("checkout", "Checkout"), text("orders", "Orders")];
  const rate = text("conversion", "Conversion");
  const sales = text("revenue", "Revenue");
  rowHeight(1, 14);
  rowHeight(2, 46);
  band(2, 2, 6, text("store", "Store conversion"), ink, "#ffffff", 20);
  band(2, 8, 2, text("twoWeeks", "14 DAYS    /    USD"), mint, ink);
  rowHeight(3, 12);
  const fills = ["#3e4dba", lake, "#007794", "#006a69"];
  stages.forEach((stage, i) => {
    const col = ["C", "D", "E", "F"][i];
    stat(4 + 2 * i, 2, stage, `=SUM(${col}16:${col}29)`, fills[i], "#ffffff");
  });
  band(4, 4, 3, text("dailyRevenue", "Daily revenue"), "#e6edff", ink);
  band(4, 7, 3, text("rateChart", "Conversion by day"), mint, ink);
  charts.push(
    { type: "Column", range: "B15:G29", position: "D5", width: 367, height: 250, fields: [5], colors: ["#495bc5"] },
    { type: "Line", range: "B15:H29", position: "G5", width: 367, height: 250, fields: [6], axisFormat: "0%", colors: ["#008a83"] },
  );
  rowHeight(12, 10);
  rowHeight(13, 39);
  const basket = text("aov", "Avg. order");
  [rate, sales, basket].forEach((label, i) => {
    put(13, 2 + i * 2, label, { fill: ink, color: "#ffffff", bold: true });
    const value = ['=IFERROR(B11/B5,"")', "=SUM(G16:G29)", '=IFERROR(E13/B11,"")'][i];
    put(13, 3 + i * 2, value, { fill: mint, color: ink, bold: true, size: 13, format: [percent, integer, "#,##0.00"][i] });
  });
  band(13, 8, 2, text("ordersVisits", "Conversion = orders / visits"), "#e6edff", ink, 10);
  rowHeight(14, 10);
  heading(15, [text("day", "Day"), ...stages, sales, rate, basket], ink);
  const days = [
    [1840, 342, 205, 95, 9400], [2120, 452, 255, 130, 12700], [1680, 378, 230, 96, 7400], [2580, 622, 314, 167, 16100],
    [3250, 648, 426, 221, 21300], [3090, 625, 445, 205, 22800], [2920, 562, 390, 188, 17920], [1830, 314, 184, 94, 8430],
    [1640, 302, 205, 110, 11500], [1980, 386, 249, 105, 8900], [2230, 480, 327, 171, 16500], [2610, 516, 358, 199, 18200],
    [3810, 935, 560, 340, 33300], [3300, 896, 503, 258, 28500],
  ];
  days.forEach((values, i) => {
    const r = i + 16;
    table(r, [String(i + 1).padStart(2, "0"), ...values, `=IFERROR(F${r}/C${r},"")`, `=IFERROR(G${r}/F${r},"")`], "#f4f7fd", {
      7: { fill: "#e6edff", color: lake, bold: true }, 8: { fill: mint, color: ink, format: percent, bold: true }, 9: { format: "#,##0.00" },
    });
  });
  return grid;
}
