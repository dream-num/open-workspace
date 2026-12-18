import type { Locale } from "@open-workspace/client-core/i18n";
import { integer, percent, sheetLayout } from "./sheet-layout";

const widths = [18, 160, 128, 126, 118, 118, 128, 125, 127, 18];

function inventory(locale: Locale, color: string) {
  const grid = sheetLayout(locale, "SKU", color, widths);
  const { text } = grid;
  const products = [text("linen", "Linen journal"), text("planner", "Week planner"), text("cards", "Card set"),
    text("markers", "Marker set"), text("deskMat", "Desk mat"), text("case", "Pencil case"),
    text("index", "Index tabs"), text("ruler", "Brass ruler"), text("ink", "Fountain ink"), text("tape", "Paper tape")];
  return { ...grid, products };
}

export function stock(locale: Locale) {
  const ink = "#0d4c3e", lake = "#00755e", foam = "#dff4e8", blue = "#ddf1ff";
  const grid = inventory(locale, lake);
  const { text, products, stat, rowHeight, heading, band, table, charts } = grid;
  const onHand = text("onHand", "On hand");
  const value = text("valuation", "Stock value");
  const added = text("stocked", "Received");
  const sold = text("shipped", "Shipped");
  rowHeight(1, 14);
  rowHeight(2, 49);
  band(2, 2, 5, text("stock", "Warehouse overview"), ink, "#ffffff", 20);
  band(2, 7, 3, "SKU    /    2026.06    /    USD", lake);
  rowHeight(3, 10);
  stat(4, 2, value, "=SUM(D17:D26)", lake, "#ffffff");
  stat(6, 2, onHand, "=SUM(C17:C26)", foam, ink);
  stat(8, 2, added, "=SUM(F17:F26)", blue, "#153c5a");
  stat(10, 2, sold, "=SUM(G17:G26)", "#f0f6fa", ink);
  band(4, 4, 6, text("movement", "Received and shipped units by product"), foam, ink);
  charts.push({ type: "Column", range: "B16:G26", fields: [4, 5], position: "D5", width: 740, height: 248, legend: true, colors: ["#0c9873", "#75b8e1"] });
  rowHeight(12, 10);
  band(13, 2, 4, text("stockRule", "Closing units = opening + receipts − shipments"), ink);
  band(13, 6, 4, text("valueRule", "Stock value = closing units × unit cost"), blue, ink);
  rowHeight(14, 8);
  rowHeight(15, 5);
  heading(16, [text("product", "Product"), onHand, value, text("start", "Opening"), added, sold,
    text("unitCost", "Unit cost"), text("turn", "Sell-through")], ink);
  const movements = [
    [180, 260, 231, 17], [84, 155, 173, 15], [320, 168, 212, 9], [140, 234, 163, 24], [97, 70, 108, 26],
    [118, 112, 155, 19], [260, 330, 383, 4], [65, 95, 79, 13], [240, 148, 155, 12], [135, 275, 251, 5],
  ];
  movements.forEach((values, i) => {
    const r = i + 17;
    table(r, [products[i], `=E${r}+F${r}-G${r}`, `=C${r}*H${r}`, ...values, `=IFERROR(G${r}/(E${r}+F${r}),"")`], "#f4faf7", {
      3: { fill: foam, bold: true, color: ink }, 4: { fill: blue, bold: true, color: "#155179" }, 9: { format: percent },
    });
  });
  return grid;
}

export function reorder(locale: Locale) {
  const ink = "#282556", plum = "#554ba5", blue = "#d9ebff", lilac = "#ece6ff", straw = "#fff1b7";
  const grid = inventory(locale, plum);
  const { text, put, products, band, stat, heading, table, rowHeight, charts } = grid;
  const order = text("orderQty", "Order qty");
  const days = text("coverage", "Days left");
  const flag = text("toBuy", "To reorder");
  rowHeight(1, 15);
  rowHeight(2, 50);
  band(2, 2, 5, text("alerts", "Reorder watchlist"), plum, "#ffffff", 20);
  band(2, 7, 2, text("safety", "Extra days of cover"), lilac, ink);
  put(2, 9, 10, { fill: straw, bold: true, color: ink, size: 16 });
  rowHeight(3, 10);
  band(4, 2, 6, text("unfilled", "Additional units needed"), lilac, ink);
  charts.push({ type: "Bar", range: "B14:C24", position: "B5", width: 774, height: 248, colors: ["#7457c6"] });
  stat(4, 8, flag, '=COUNTIF(C15:C24,">0")', ink, "#ffffff");
  stat(6, 8, order, "=SUM(C15:C24)", lilac, ink);
  stat(8, 8, text("risk", "Out of stock"), '=COUNTIFS(D15:D24,0,D15:D24,"<>")', straw, ink);
  stat(10, 8, text("costOrder", "Order value    /    USD"), "=SUM(I15:I24)", blue, ink);
  rowHeight(12, 10);
  band(13, 2, 8, text("targetStock", "Target = daily demand × (lead time + extra days). Blank input means unknown. Zero means no stock or demand."), "#f5f4fb", ink, 10);
  heading(14, [text("product", "Product"), order, text("onHand", "On hand"), text("dailyDemand", "Daily units"),
    text("lead", "Lead days"), days, text("unitCost", "Unit cost"), text("orderValue", "Order value")], ink);
  grid.rules.push(
    { range: "C15:C24", condition: "=C15>0", fill: "#563db1", color: "#ffffff" },
    { range: "D15:D24", condition: "=AND(ISNUMBER(D15),D15=0)", fill: "#a02745", color: "#ffffff" },
  );
  const data = [[77, 11, 8, 17], [134, 5, 6, 15], [0, 8, 3, 9], [46, 12, 7, 24], [68, 6, 5, 26],
    [31, 2, 4, 19], [105, 18, 3, 4], [61, 4, 12, 13], [149, 7, 4, 12], [98, 10, 6, 5]];
  data.forEach(([count, demand, lead, price], i) => {
    const r = i + 15;
    table(r, [products[i], `=IF(COUNT(D${r}:F${r},$I$2)<4,"",MAX(0,ROUNDUP(E${r}*(F${r}+$I$2)-D${r},0)))`, count, demand, lead,
      `=IF(OR(COUNT(D${r}:E${r})<2,E${r}<=0),"",D${r}/E${r})`, price, `=IF(COUNT(C${r},H${r})<2,"",C${r}*H${r})`], "#f6f6fc", {
      3: { fill: lilac, color: ink, bold: true }, 5: { fill: blue, color: ink }, 7: { fill: straw, color: ink, format: "0.0" }, 9: { bold: true, color: plum },
    });
  });
  return grid;
}

export function construction(locale: Locale) {
  const ink = "#1a3947", clay = "#b14232", paper = "#f8f4ef", sky = "#e4f2f4";
  const grid = sheetLayout(locale, "USD", clay, widths);
  const { text, put, stat, band, heading, table, rowHeight, charts } = grid;
  const plan = text("estimateCol", "Estimate");
  const actual = text("actual", "Actual");
  const left = text("remaining", "Remaining");
  const used = text("used", "Used");
  rowHeight(1, 15);
  rowHeight(2, 50);
  band(2, 2, 6, text("fitOut", "Fit-out cost control"), ink, "#ffffff", 20);
  band(2, 8, 2, text("phase", "Phase 01    /    USD"), clay, "#ffffff", 12);
  rowHeight(3, 10);
  stat(4, 2, plan, "=SUM(C17:C25)", sky, ink);
  stat(4, 4, actual, "=SUM(D17:D25)", paper, clay);
  stat(4, 6, left, "=B5-D5", ink, "#ffffff");
  stat(4, 8, used, '=IFERROR(D5/B5,"")', clay, "#ffffff", percent);
  rowHeight(6, 12);
  band(7, 2, 5, text("compare", "Estimated and actual costs by trade"), sky, ink);
  band(7, 7, 3, text("breakdown", "Actual costs by type"), paper, clay);
  for (let row = 8; row <= 14; row++) rowHeight(row, 36);
  charts.push({ type: "Bar", range: "B16:D25", position: "B8", width: 648, height: 250, fields: [1, 2], colors: ["#75b4c2", "#c85e49"], legend: true });
  const types = [text("material", "Materials"), text("labour", "Labor"), text("rental", "Equipment")];
  types.forEach((label, i) => {
    const col = ["E", "F", "G"][i];
    const row = 9 + i;
    put(row, 7, label, { fill: paper, color: ink, bold: true });
    put(row, 8, `=SUM(${col}17:${col}25)`, { fill: paper, color: clay, bold: true, format: integer });
    put(row, 9, `=IFERROR(H${row}/D5,"")`, { fill: sky, color: ink, format: percent });
  });
  band(13, 7, 2, text("overBudget", "Trades above estimate"), paper, ink);
  put(13, 9, '=COUNTIF(H17:H25,"<0")', { fill: clay, color: "#ffffff", bold: true, size: 14 });
  rowHeight(15, 10);
  heading(16, [text("trade", "Trade"), plan, actual, ...types, left, used], ink);
  const trades = [text("siteSetup", "Site setup"), text("flooring", "Flooring"), text("partitions", "Partitions"),
    text("electric", "Electrical"), text("plumbing", "Plumbing"), text("joinery", "Joinery"),
    text("painting", "Painting"), text("lighting", "Lighting"), text("finish", "Finishing")];
  const costs = [[4800, 750, 2800, 600], [13600, 6800, 7200, 800], [11200, 5280, 3900, 740],
    [15600, 7800, 6250, 970], [9600, 4500, 4200, 350], [14900, 9300, 6100, 600],
    [8300, 3200, 3100, 970], [8500, 4200, 2840, 430], [6100, 2310, 2650, 755]];
  costs.forEach(([budget, ...values], i) => {
    const r = i + 17;
    table(r, [trades[i], budget, `=SUM(E${r}:G${r})`, ...values, `=C${r}-D${r}`, `=IFERROR(D${r}/C${r},"")`], "#f4f9fa", {
      4: { fill: paper, bold: true, color: clay }, 8: { fill: sky, color: ink }, 9: { format: percent, color: ink, bold: true },
    });
  });
  return grid;
}
