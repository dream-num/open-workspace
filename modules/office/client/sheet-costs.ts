import { integer, percent, sheetLayout } from "./sheet-layout";

const widths = [18, 175, 120, 120, 120, 120, 120, 120, 120, 18];

export function event() {
  const wine = "#722239", moss = "#414f22", leaf = "#e9eedc", paper = "#fff4ea";
  const grid = sheetLayout("USD", wine, widths);
  const { put, band, stat, rowHeight, heading, table, charts } = grid;
  const budget = "Budget";
  const actual = "Actual";
  const left = "Remaining";
  rowHeight(1, 14);
  rowHeight(2, 52);
  band(2, 2, 5, "Autumn market    /    Event budget", paper, wine, 19);
  band(2, 7, 3, "USD     ·     Edit units and unit prices", wine);
  rowHeight(3, 10);
  band(4, 2, 3, "Where the money went", wine);
  band(4, 5, 3, "Budget and actual", moss);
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
  band(13, 2, 3, "Expected attendance", leaf, moss);
  put(13, 5, 360, { fill: paper, color: wine, bold: true, format: integer });
  band(13, 6, 3, "Actual cost per guest", leaf, moss);
  put(13, 9, '=IFERROR(H9/E13,"")', { fill: paper, color: wine, bold: true, format: "#,##0.00" });
  rowHeight(14, 10);
  heading(15, ["Category", actual, budget, "Units", "Unit price", left,
    "Share", "Used"], moss);
  const lines = ["Venue", "Catering", "Lighting",
    "Signage", "Security", "Print", "Transport"];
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

export function reconcile() {
  const ink = "#183655", sky = "#d9edf6", salmon = "#ffe7df", red = "#81362d";
  const grid = sheetLayout("USD", ink, widths);
  const { band, stat, put, rowHeight, heading, table, charts } = grid;
  const planned = "Planned";
  const actual = "Paid out";
  const diff = "Variance";
  const colors = ["#216598", "#ed8e7b", "#8fc8d9", "#e8b967", "#5c6da5", "#8ba39f"];
  rowHeight(1, 14);
  rowHeight(2, 46);
  band(2, 2, 6, "Monthly reconciliation", ink, "#ffffff", 20);
  band(2, 8, 2, "2026.06    /    USD", sky, ink, 13);
  rowHeight(3, 10);
  stat(4, 2, planned, "=SUM(C17:C22)", sky, ink);
  stat(4, 4, actual, "=SUM(D17:D22)", salmon, red);
  stat(4, 6, diff, "=D5-B5", sky, ink);
  stat(4, 8, "Unmatched lines", '=COUNTIF(E17:E22,"<>0")', salmon, red);
  rowHeight(6, 12);
  band(7, 2, 4, "01    /    Planned payments", sky, ink);
  band(7, 6, 4, "02    /    Payments made", salmon, red);
  for (let row = 8; row <= 14; row++) rowHeight(row, 35);
  charts.push(
    { type: "Donut", range: "B16:C22", position: "B8", width: 532, height: 243, colors, legend: true },
    { type: "Donut", range: "B16:D22", position: "F8", width: 477, height: 243, fields: [2], colors, legend: true },
  );
  rowHeight(15, 10);
  heading(16, ["Category", planned, actual, diff, "Plan share", "Actual share",
    "Reference", "Check"], ink);
  const lines = ["Rent", "Software", "Transport",
    "Supplies", "Travel", "Insurance"];
  const payments = [[4100, 4100], [2750, 3420], [2100, 1940], [1580, 1580], [1870, 2440], [1260, 1260]];
  payments.forEach(([plan, paid], i) => {
    const r = i + 17;
    table(r, [lines[i], plan, paid, `=D${r}-C${r}`, `=IFERROR(C${r}/B$5,"")`, `=IFERROR(D${r}/D$5,"")`,
      `PV-${6021 + i}`, `=IF(E${r}=0,"✓","≠")`], "#f4f9fc", {
      3: { fill: sky, color: ink }, 4: { fill: salmon, color: red }, 5: { bold: true }, 6: { format: percent },
      7: { format: percent }, 9: { format: undefined, size: 14, bold: true, color: ink },
    });
  });
  put(24, 2, "✓  Amounts match      ≠  Review the payment against the receipt", { fill: sky, color: ink, align: "left" }, 8);
  return grid;
}
export function wallet() {
  const berry = "#773b52", lilac = "#ece8fb", rose = "#fae1e6", aqua = "#dcf0f4", mint = "#e3f2e5";
  const grid = sheetLayout("USD", berry, widths);
  const { band, stat, put, rowHeight, heading, table, charts } = grid;
  const income = "Income";
  const spend = "Expenses";
  const saved = "Savings";
  rowHeight(1, 16);
  rowHeight(2, 52);
  band(2, 2, 6, "Where my money goes", rose, berry, 21);
  band(2, 8, 2, "01    /    2026    ·    USD", berry);
  rowHeight(3, 12);
  stat(4, 2, income, "=SUM(C17:C23)", mint, "#305440");
  stat(4, 4, spend, "=SUM(E17:E23)", rose, berry);
  stat(4, 6, saved, "=SUM(G17:G23)", lilac, "#483c82");
  stat(4, 8, "Unallocated", "=B5-D5-F5", aqua, "#1b5564");
  rowHeight(6, 10);
  band(7, 2, 4, "Monthly split", lilac, "#483c82");
  band(7, 6, 4, "Your savings goals", aqua, "#1b5564");
  charts.push({ type: "Donut", range: "B26:C29", position: "B8", width: 533, height: 194, legend: true,
    colors: ["#d68799", "#8576cb", "#64afbb"] });
  const goals = ["Emergency", "Travel", "Education"];
  goals.forEach((_, i) => {
    const row = 8 + i * 2;
    put(row, 6, `=F${i + 17}`, { fill: aqua, color: "#1b5564", bold: true });
    put(row, 7, `=G${i + 17}`, { fill: aqua, format: integer });
    put(row, 8, `=H${i + 17}`, { fill: aqua, format: integer });
    put(row, 9, `=I${i + 17}`, { fill: aqua, format: percent, color: "#483c82", bold: true });
    put(row + 1, 6, `=REPT("●",ROUND(MIN(1,MAX(0,N(I${row})))*28,0))`, { align: "left", color: "#558d98", size: 11 }, 4);
  });
  band(14, 6, 4, "Goal    /    Saved    /    Target    /    Progress", lilac, "#483c82", 10);
  rowHeight(15, 10);
  heading(16, [income, "Amount", spend, "Amount", saved, "Saved",
    "Target", "Progress"], berry);
  const salaries = ["Salary", "Contract", "Interest"];
  const items = ["Housing", "Food", "Transport", "Utilities",
    "Insurance", "Leisure", "Fitness"];
  items.forEach((label, i) => {
    const r = 17 + i;
    table(r, [salaries[i] ?? "", [5100, 680, 48][i] ?? "", label, [1690, 584, 182, 210, 154, 310, 115][i], goals[i] ?? "",
      [860, 420, 270][i] ?? "", [900, 650, 400][i] ?? "", `=IFERROR(G${r}/H${r},"")`], "#fff9fa", {
      2: { fill: mint }, 4: { fill: rose }, 6: { fill: lilac }, 8: { fill: aqua }, 9: { format: percent, color: berry },
    });
  });
  band(25, 2, 8, "The ring shows expenses, savings and any money left. A negative balance means plans exceed income.", rose, berry, 10);
  heading(26, ["Category", "Amount"], berry);
  [spend, saved, "Unallocated"].forEach((label, i) => {
    put(27 + i, 2, label, { fill: lilac, align: "left" });
    put(27 + i, 3, ["=D5", "=F5", "=MAX(0,H5)"][i], { format: integer });
  });
  return grid;
}
