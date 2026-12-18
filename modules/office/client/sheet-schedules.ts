import type { Locale } from "@open-workspace/client-core/i18n";
import { percent, sheetLayout } from "./sheet-layout";

export function project(locale: Locale) {
  const ink = "#103d43", dark = "#00716b", mint = "#b8e4d4", coral = "#ffe3cc";
  const grid = sheetLayout(locale, "W01 — W12", dark, [16, 188, 88, 74, 84, ...Array<number>(12).fill(49), 92, 16]);
  const { text, put, band, heading, rowHeight } = grid;
  const owner = text("owner", "Owner");
  const status = text("progressCol", "Progress");
  rowHeight(1, 16);
  rowHeight(2, 48);
  band(2, 2, 4, text("launch", "Launch schedule"), ink, "#ffffff", 20);
  band(2, 6, 13, text("launchHint", "Enter the first week and duration. The timeline follows the plan."), mint, ink);
  rowHeight(3, 12);
  const tasks = [
    text("discovery", "Discovery"), text("outline", "Scope"), text("flow", "User flows"),
    text("mockup", "Prototype"), text("usability", "Usability study"), text("visual", "Visual design"),
    text("clientBuild", "Interface"), text("serviceBuild", "Services"), text("qa", "Integration tests"),
    text("pilot", "Pilot"), text("rollout", "Rollout"), text("retro", "Review"),
  ];
  const starts = [1, 2, 2, 3, 4, 5, 6, 5, 8, 9, 11, 12];
  const lengths = [2, 1, 2, 2, 2, 2, 3, 4, 2, 2, 1, 1];
  const progress = [1, 1, 1, 1, 0.9, 0.7, 0.35, 0.55, 0.15, 0, 0, 0];
  const phases = [text("frame", "01    /    Define"), text("make", "02    /    Build"), text("release", "03    /    Release")];
  const tones = [mint, coral, "#d7e5ff"];
  const pens = [dark, "#c25b23", "#385fbb"];
  const owners = ["Lin", "Noa", "Emi", "Kai", "Noa", "Emi", "Mia", "Alex", "Mia", "Kai", "Lin", "Alex"];
  heading(4, [text("task", "Task"), owner, text("startWeek", "Start"), text("duration", "Weeks")], ink);
  for (let week = 1; week <= 12; week++) {
    put(4, 5 + week, week, { fill: dark, color: "#ffffff", bold: true, format: "00" });
  }
  put(4, 18, status, { fill: ink, color: "#ffffff", bold: true });
  tasks.forEach((task, i) => {
    const phase = Math.floor(i / 4), r = 6 + i + phase;
    if (i % 4 === 0) band(r - 1, 2, 17, phases[phase], tones[phase], ink);
    rowHeight(r, 34);
    put(r, 2, task, { color: ink, bold: true, align: "left" });
    put(r, 3, owners[i]);
    put(r, 4, starts[i], { fill: "#f2f7f7" });
    put(r, 5, lengths[i], { fill: "#f2f7f7" });
    for (let w = 0; w < 12; w++) {
      const col = String.fromCharCode(70 + w);
      put(r, w + 6, `=IF(AND($D${r}>0,${col}$4>=$D${r},${col}$4<$D${r}+$E${r}),"━━","")`,
        { fill: w % 2 ? "#f5f9f9" : "#ffffff", color: pens[phase], bold: true, size: 14 });
    }
    put(r, 18, progress[i], { format: percent, color: pens[phase], fill: tones[phase], bold: true });
  });
  phases.forEach((_, i) => {
    const start = 6 + i * 5;
    grid.rules.push({ range: `F${start}:Q${start + 3}`, condition: `=F${start}="━━"`, fill: pens[i], color: pens[i] });
  });
  band(20, 2, 4, text("completed", "Tasks completed"), ink);
  put(20, 6, '=COUNTIF(R6:R19,1)', { fill: mint, color: ink, bold: true }, 3);
  band(20, 9, 7, text("average", "Average progress"), ink);
  put(20, 16, "=AVERAGE(R6:R19)", { fill: mint, color: ink, bold: true, format: percent }, 3);
  return grid;
}

export function shifts(locale: Locale) {
  const ink = "#193f61", light = "#e9f6ff", blue = "#276fa4";
  const grid = sheetLayout(locale, "7D", blue, [18, 157, ...Array<number>(7).fill(112), 102, 18]);
  const { text, put, band, rowHeight } = grid;
  const fills = ["#f0f2f6", "#bce7db", "#ccdefe", "#ffe7c4"];
  const colors = ["#435365", "#105842", "#21487e", "#874b0c"];
  const labels = [text("off", "Rest"), text("early", "Early"), text("midday", "Midday"), text("late", "Late")];
  rowHeight(1, 16);
  rowHeight(2, 46);
  band(2, 2, 5, text("rota", "Team shift planner"), ink, "#ffffff", 20);
  band(2, 7, 2, text("weekStart", "Week starting"), light, ink);
  put(2, 9, "=DATE(2026,6,1)", { fill: blue, color: "#ffffff", bold: true, format: "yyyy-mm-dd" }, 2);
  rowHeight(3, 10);
  band(4, 2, 1, text("key", "Shift codes"), ink);
  labels.forEach((label, i) => {
    put(4, 3 + 2 * i, i, { fill: fills[i], color: colors[i], bold: true });
    put(4, 4 + 2 * i, label, { fill: fills[i], color: colors[i], bold: true });
  });
  labels.forEach((_, i) => grid.rules.push({
    range: "C8:I17", condition: `=AND(ISNUMBER(C25),C25=${i})`, fill: fills[i], color: colors[i],
  }));
  band(5, 2, 9, text("rotaHint", "Use the codes above in the editable roster below. Each shift counts as eight hours."), light, ink, 10);
  rowHeight(6, 10);
  band(7, 2, 1, text("crew", "Team member"), ink);
  put(7, 10, text("hours", "Hours"), { fill: ink, color: "#ffffff", bold: true });
  for (let i = 0; i < 7; i++) put(7, 3 + i, `=$I$2+${i}`, { fill: i < 5 ? blue : ink, color: "#ffffff", format: "mm-dd", bold: true });
  const crew = ["Yun", "Kim", "Alex", "Rio", "Jan", "Max", "Chen", "Viv", "Sora", "Lou"];
  const rotations = ["1112200", "0222330", "3310011", "2003223", "0033311", "1230012", "2111200", "3022210", "3300112", "0112023"];
  crew.forEach((name, i) => {
    const r = 8 + i;
    rowHeight(r, 32);
    put(r, 2, name, { fill: light, color: ink, align: "left", bold: true });
    for (let day = 0; day < 7; day++) {
      const dayCol = String.fromCharCode(67 + day);
      const shift = dayCol + (25 + i);
      put(r, day + 3, `=IF(${shift}="","",IFERROR(CHOOSE(${shift}+1,$D$4,$F$4,$H$4,$J$4),"?"))`, { fill: i % 2 ? light : "#ffffff", color: ink, bold: true });
    }
    put(r, 10, `=COUNTIFS(C${25 + i}:I${25 + i},">0",C${25 + i}:I${25 + i},"<=3")*8`, { fill: "#cfe4f8", color: ink, bold: true });
  });
  for (let i = 1; i < 4; i++) {
    put(18 + i, 2, labels[i], { fill: fills[i], color: colors[i], bold: true, align: "left" });
    for (let day = 0; day < 7; day++) {
      const col = String.fromCharCode(67 + day);
      put(18 + i, day + 3, `=COUNTIF(${col}25:${col}34,${i})`, { fill: fills[i], color: colors[i], bold: true });
    }
    put(18 + i, 10, `=SUM(C${18 + i}:I${18 + i})*8`, { fill: fills[i], color: colors[i], bold: true });
  }
  band(23, 2, 9, text("roster", "Edit shifts here    /    0 rest    1 early    2 midday    3 late"), ink);
  for (let i = 0; i < 7; i++) put(24, 3 + i, `=$I$2+${i}`, { fill: light, color: ink, format: "mm-dd", bold: true });
  rotations.forEach((codes, i) => {
    put(25 + i, 2, `=B${8 + i}`, { color: ink, bold: true, align: "left" });
    [...codes].forEach((code, day) => put(25 + i, day + 3, Number(code), { fill: day % 2 ? light : "#f6fafc" }));
  });
  return grid;
}
