import type { Locale } from "@open-workspace/client-core/i18n";
import { sheetLayout } from "./sheet-layout";

export function priorities(locale: Locale) {
  const ink = "#383045", shell = "#f7f5f8";
  const grid = sheetLayout(locale, "2 × 2", ink, [16, 231, 112, 105, 80, 140, 140, 140, 140, 16]);
  const { text, band, put, rowHeight, heading } = grid;
  const themes = [
    ["#f8cfc8", "#fff2ee", "#7f302e"], ["#f6db8f", "#fff7df", "#71520e"],
    ["#c5dcc0", "#ecf6e9", "#2e5436"], ["#bcdbe8", "#eef6fc", "#294c63"],
  ];
  const names = [text("do", "Do now"), text("plan", "Schedule"), text("delegate", "Delegate"), text("omit", "Reconsider")];
  rowHeight(1, 16);
  rowHeight(2, 48);
  band(2, 2, 4, text("matrix", "Task priorities"), ink, "#ffffff", 20);
  band(2, 6, 4, text("binary", "Set importance and urgency to 1 for yes or 0 for no."), shell, ink);
  rowHeight(3, 12);
  heading(4, [text("task", "Task"), text("important", "Important"), text("urgent", "Urgent"), text("sortCode", "Key")], ink);
  const tasks = [
    text("fix", "Repair payment flow"), text("brief", "Prepare summer brief"),
    text("room", "Reserve meeting space"), text("palette", "Test new color themes"),
    text("vendor", "Confirm supplier quote"), text("mentor", "Plan mentoring sessions"),
    text("list", "Update guest list"), text("decor", "Rearrange office plants"),
    text("launchCopy", "Approve launch copy"), text("roadmap", "Review quarterly goals"),
    text("proof", "Check event name tags"), text("survey", "Plan the next survey"),
  ];
  const flags = [[1, 1], [1, 0], [0, 1], [0, 0], [1, 1], [1, 0], [0, 1], [0, 0], [1, 1], [1, 0], [0, 1], [1, 0]];
  // The key combines a quadrant and an ordinal within it. Changing either input reflows both lists.
  for (let i = 0; i < 16; i++) {
    const r = i + 5, fill = i % 2 ? shell : "#ffffff";
    rowHeight(r, 34);
    put(r, 2, tasks[i] ?? "", { fill, color: ink, align: "left" });
    put(r, 3, flags[i]?.[0] ?? "", { fill, bold: true });
    put(r, 4, flags[i]?.[1] ?? "", { fill, bold: true });
    put(r, 5, `=IF(OR(B${r}="",COUNT(C${r}:D${r})<2),"",(4-C${r}*2-D${r})*100+COUNTIFS(B$5:B${r},"<>",C$5:C${r},C${r},D$5:D${r},D${r}))`, { fill, color: ink });
  }
  names.forEach((title, index) => {
    const [top, fill, color] = themes[index];
    const start = index < 2 ? 4 : 13, col = 6 + (index % 2) * 2;
    const base = (index + 1) * 100;
    band(start, col, 1, `0${index + 1}    ${title}`, top, color);
    put(start, col + 1, `=COUNTIFS(E5:E20,">${base}",E5:E20,"<${base + 100}")`, { fill: top, color, bold: true });
    for (let j = 1; j <= 7; j++) {
      put(start + j, col, `=IFERROR(INDEX(B5:B20,MATCH(${base + j},E5:E20,0)),"")`, { fill, color, align: "left", bold: true }, 2);
    }
    grid.rules.push({ range: "E5:E20", condition: `=AND(E5>${base},E5<${base + 100})`, color, fill: top });
  });
  rowHeight(21, 12);
  band(22, 2, 8, text("matrixNote", "Each quadrant shows the first seven matching tasks. The count includes all tasks in the list."), shell, ink, 10);
  return grid;
}

export function editorial(locale: Locale) {
  const ink = "#1b3156", peach = "#ffddbc", pale = "#eef3fd", brown = "#7d3816";
  const grid = sheetLayout(locale, "2026", ink, [18, ...Array<number>(7).fill(113), 122, 122, 18]);
  const { text, band, put, rowHeight, stat } = grid;
  rowHeight(1, 14);
  rowHeight(2, 49);
  band(2, 2, 5, text("calendar", "Editorial calendar"), ink, "#ffffff", 20);
  put(2, 7, "=DATE(2026,6,1)", { fill: "#33547e", color: "#ffffff", size: 16, format: "yyyy-mm", bold: true }, 2);
  band(2, 9, 2, text("posts", "Posts by channel"), peach, brown);
  rowHeight(3, 10);
  const formatter = Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  for (let day = 0; day < 7; day++) {
    put(4, 2 + day, formatter.format(Date.UTC(2026, 5, 1 + day)), { fill: day < 5 ? ink : peach, color: day < 5 ? "#ffffff" : brown, bold: true });
  }
  const first = "DATE(YEAR($G$2),MONTH($G$2),1)";
  for (let week = 0; week < 6; week++) {
    const r = 5 + week * 2;
    rowHeight(r, 23);
    rowHeight(r + 1, 31);
    for (let day = 0; day < 7; day++) {
      const col = String.fromCharCode(66 + day);
      const date = `${first}-WEEKDAY(${first},2)+${1 + week * 7 + day}`;
      const count = `COUNTIF($B$20:$B$35,${col}${r})`;
      put(r, day + 2, `=IF(MONTH(${date})=MONTH($G$2),${date},"")`, { fill: day < 5 ? pale : "#fff1e3", color: ink, bold: true, format: "dd" });
      put(r + 1, day + 2, `=IF(OR(${col}${r}="",${count}=0),"",${count})`, { color: brown, bold: true });
    }
    grid.rules.push({ range: `B${r + 1}:H${r + 1}`, condition: `=ISNUMBER(B${r + 1})`, fill: peach, color: brown });
  }
  const channels = [text("blog", "Blog"), text("social", "Social"), text("video", "Video"), text("email", "Email")];
  channels.forEach((name, i) => {
    const r = 4 + 2 * i;
    const value = `=COUNTIFS(C20:C35,I${r},B20:B35,">="&${first},B20:B35,"<"&DATE(YEAR(G2),MONTH(G2)+1,1))`;
    stat(r, 9, name, value, i % 2 ? pale : "#dae9ff", ink);
  });
  stat(12, 9, text("scheduled", "Scheduled"), "=SUM(I5,I7,I9,I11)", ink, "#ffffff");
  rowHeight(17, 10);
  band(18, 2, 9, text("calendarHint", "Set the month in G2. Numbers under dates count scheduled pieces. Use the channel names from the right."), pale, ink, 10);
  const headings = [text("day", "Day"), text("channel", "Channel"), text("story", "Story"), text("owner", "Owner"),
    text("format", "Format"), text("stage", "Stage")];
  [2, 3, 4, 8, 9, 10].forEach((col, i) => band(19, col, col === 4 ? 4 : 1, headings[i], ink));
  const titles = [text("diary", "A week inside our studio"), text("tour", "Studio tour in sixty seconds"),
    text("materials", "Choosing local materials"), text("monthly", "A letter from the team"),
    text("process", "From sketch to shelf"), text("storyTips", "Three ways to reuse a box"),
    text("makers", "Meet the makers"), text("guidePost", "A guide to our new collection")];
  const formats = [text("storyFormat", "Article"), text("gallery", "Gallery"), text("clip", "Clip"), text("letterFormat", "Letter")];
  const stages = [text("published", "Published"), text("checking", "Review"), text("draft", "Draft")];
  const days = [2, 4, 4, 8, 10, 12, 16, 19];
  const channelIds = [0, 2, 1, 3, 0, 1, 2, 0];
  for (let i = 0; i < 16; i++) {
    const r = 20 + i, fill = i % 2 ? pale : "#ffffff", channel = channelIds[i];
    put(r, 2, days[i] ? `=DATE(2026,6,${days[i]})` : "", { fill, format: "mm-dd" });
    put(r, 3, channels[channel] ?? "", { fill, color: ink, bold: true });
    put(r, 4, titles[i] ?? "", { fill, align: "left" }, 4);
    put(r, 8, i < titles.length ? ["Lin", "Mia", "Rio"][i % 3] : "", { fill });
    put(r, 9, formats[channel] ?? "", { fill });
    put(r, 10, i < titles.length ? stages[Math.floor(i / 3)] : "", { fill: "#fff1e3", color: brown });
  }
  return grid;
}
