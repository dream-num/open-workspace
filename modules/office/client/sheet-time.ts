import type { Locale } from "@open-workspace/client-core/i18n";
import { percent, sheetLayout } from "./sheet-layout";

const widths = [18, 155, 124, 124, 124, 124, 124, 124, 124, 18];

export function meetings(locale: Locale) {
  const ink = "#192f49", ocean = "#0e6178", sky = "#e7f1fe", mint = "#d7f3ee", hours = '0.0" h"';
  const grid = sheetLayout(locale, "2W", ocean, widths);
  const { text, band, rowHeight, stat, heading, table, charts } = grid;
  const booked = text("booked", "Meeting time");
  const available = text("free", "Available");
  const count = text("meetings", "Meetings");
  rowHeight(1, 14);
  rowHeight(2, 48);
  band(2, 2, 6, text("weekCompare", "Calendar load"), ink, "#ffffff", 20);
  band(2, 8, 2, "06.01 — 06.12    /    2026", mint, ocean);
  rowHeight(3, 12);
  band(4, 2, 4, text("thisWeek", "This week"), ocean);
  band(4, 6, 4, text("nextWeek", "Next week"), "#375b94");
  stat(5, 2, booked, "=SUM(C17:C21)", mint, ink, hours);
  stat(5, 4, available, "=SUM(D17:D21)", mint, ink, hours);
  stat(5, 6, booked, "=SUM(C22:C26)", sky, ink, hours);
  stat(5, 8, available, "=SUM(D22:D26)", sky, ink, hours);
  rowHeight(7, 10);
  band(8, 2, 5, text("dailyTime", "Daily schedule    /    hours"), "#eef6f7", ink);
  band(8, 7, 3, text("dailyMeetings", "Meetings per day"), sky, ink);
  for (let row = 9; row <= 14; row++) rowHeight(row, 37);
  charts.push(
    { type: "ColumnStacked", range: "B16:D26", position: "B9", width: 648, height: 220, colors: ["#008b90", "#91ded4"], fields: [1, 2], legend: true },
    { type: "Line", range: "B16:E26", position: "G9", width: 370, height: 220, colors: ["#326dc9"], fields: [3] },
  );
  rowHeight(15, 10);
  heading(16, [text("day", "Day"), booked, available, count, text("workday", "Work hours"),
    text("away", "Away"), text("protected", "Focus"), text("meetingRate", "Booked %")], ink);
  const days = [[2.5, 4, 0, 3], [4, 6, 0, 2], [3.5, 5, 0, 2], [1, 1, 4, 2], [2, 3, 0, 2.5],
    [3, 4, 0, 2], [2.5, 3, 0, 2.5], [1, 2, 0, 3], [0, 0, 8, 0], [1.5, 2, 0, 3.5]];
  days.forEach(([duration, events, away, focus], i) => {
    const r = i + 17;
    table(r, [`=DATE(2026,6,${i < 5 ? i + 1 : i + 3})`, duration, `=MAX(0,F${r}-G${r}-H${r}-C${r})`, events, 8, away, focus,
      `=IF(F${r}>G${r},C${r}/(F${r}-G${r}),"")`], "#f6f9fb", {
      2: { format: "mm-dd", fill: i < 5 ? mint : sky }, 3: { format: hours }, 4: { format: hours, fill: mint, color: ocean, bold: true },
      6: { format: hours }, 7: { format: hours }, 8: { format: hours }, 9: { format: percent, fill: sky, color: ink, bold: true },
    });
  });
  grid.rules.push({ range: "C17:C26", condition: "=SUM(C17,G17:H17)>F17", fill: "#ffc2af", color: "#782208" });
  band(28, 2, 8, text("capacity", "Available time excludes leave, meetings and focus blocks. Coral marks days booked beyond capacity."), sky, ink, 10);
  return grid;
}

export function checkIn(locale: Locale) {
  const ink = "#244348", teal = "#087979", pink = "#ffdcdc", pale = "#e3f5f3", sun = "#ffebae";
  const grid = sheetLayout(locale, "14D", teal, widths);
  const { text, put, stat, band, rowHeight, heading, charts } = grid;
  const energy = text("energy", "Energy");
  const mood = text("mood", "Mood");
  const rest = text("sleep", "Sleep (h)");
  rowHeight(1, 12);
  rowHeight(2, 47);
  band(2, 2, 5, text("checkIn", "Daily check-in"), pale, ink, 22);
  band(2, 7, 3, text("scales", "Rate energy and mood from 1 to 5"), teal);
  rowHeight(3, 10);
  stat(4, 2, text("meanEnergy", "Average energy"), '=IFERROR(AVERAGE(C15:C28),"")', pale, ink, "0.0");
  stat(6, 2, text("meanMood", "Average mood"), '=IFERROR(AVERAGE(D15:D28),"")', pink, ink, "0.0");
  stat(8, 2, text("meanSleep", "Average sleep (h)"), '=IFERROR(AVERAGE(E15:E28),"")', sun, ink, "0.0");
  charts.push({ type: "Line", range: "B14:D28", fields: [1, 2], colors: [teal, "#d96378"], position: "D4", width: 740, height: 207, legend: true });
  rowHeight(10, 10);
  const scores = [3, 4, 5, 4, 3, 2, 4, 5, 4, 2, 3, 4, 3, 5];
  const moods = [4, 3, 4, 5, 4, 3, 3, 4, 5, 3, 4, 3, 4, 5];
  const sleep = [6.5, 7, 8.5, 7, 6.5, 6, 7.5, 8.5, 7, 6, 7.5, 7, 7.5, 8];
  band(11, 2, 2, text("rhythm", "Two weeks at a glance"), ink);
  const scale = [pink, "#ffdfc6", sun, "#ceefc8", "#9bdfd6"];
  for (let i = 0; i < scale.length; i++) {
    const col = String.fromCharCode(68 + i);
    const level = i + 1;
    put(11, 4 + i, level, { bold: true, fill: scale[i], color: ink });
    put(12, 4 + i, `=COUNTIF(D15:D28,${col}11)`, { bold: true, color: ink });
  }
  band(12, 2, 2, text("moodDays", "Days at each mood score"), pale, ink, 10);
  rowHeight(13, 10);
  heading(14, [text("day", "Day"), energy, mood, rest], ink);
  band(14, 6, 4, text("reflection", "A moment to remember"), teal);
  const notes = [text("walk", "Walked along the river before work."), text("focusTime", "Finished the first draft before lunch."),
    text("dinner", "Shared dinner with friends."), text("read", "Put the phone away and read for an hour.")];
  scores.forEach((value, i) => {
    const r = 15 + i, fill = i % 2 ? "#f4faf9" : "#ffffff";
    put(r, 2, `=DATE(2026,6,${i + 1})`, { align: "left", format: "mm-dd", color: ink, bold: true, fill });
    put(r, 3, value, { color: ink, fill, bold: true });
    put(r, 4, moods[i], { color: ink, fill, bold: true });
    put(r, 5, sleep[i], { color: ink, fill, format: "0.0" });
    put(r, 6, notes[i] ?? "", { align: "left", fill }, 4);
  });
  scale.forEach((fill, i) => grid.rules.push({
    range: "C15:D28", condition: `=C15=${i + 1}`, fill, color: ink,
  }));
  return grid;
}
