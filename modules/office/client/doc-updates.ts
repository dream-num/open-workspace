import type { DocLayout } from "./doc-layout";

export async function inside({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const plum = "#57213f", grey = "#f3eff1";
  label("NO. 08   /   COMMON ROOM                           SEPTEMBER 2026", { rule: plum });
  title("Inside the studio", { size: 43, italic: true, color: plum });
  await image("atelier", "Long desks in the new design studio", 242);
  heading("A longer table for lunch", { size: 22 });
  paragraph("The model shop moved upstairs last week. We asked Lila Chen, who drew the new floor plan, what she wanted to keep downstairs.");
  paragraph("“The first thing we measured was the old lunch table. We built two more the same height so the whole team can sit together.”", { size: 15, face: serif, italic: true, color: plum });
  table([
    ["New faces", "Open call"],
    ["Welcome Jo and An to the print team. Find them beside the drying racks on level two.", "Share a sketch of the courtyard by Sep 18. The garden group will select three ideas to test."],
  ], { widths: [1, 1], header: plum, rowColors: [plum, grey], size: 12 });
  label("NEXT ISSUE    /    Send ideas to inside@common.example by Sep 24.", { color: plum, rule: plum, before: 12 });
}

export async function casebook({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const gold = "#996000", charcoal = "#242525";
  label("FIELD NOTES     /     CUSTOMER STORY                          01   /   02", { color: gold, rule: "#e8ac14" });
  title("Coffee before the train", { size: 37, face: serif, color: charcoal });
  await image("pour", "A glass coffee pot and ceramic filter", 380);
  paragraph("94 seconds faster", { color: gold, size: 31, bold: true, after: 3 });
  paragraph("How a station café cut the morning queue with two pickup shelves.", { size: 15, face: serif });
  heading("The bottleneck", { color: gold });
  paragraph("At 8:15 the line reached the platform doors. Paid orders waited beside the till while the cashier looked for names. Twice a day a second barista had to leave the machine to clear the counter.", { size: 13 });
  label("CLIENT   /   PLATFORM COFFEE                          3 LOCATIONS    •    6 WEEKS", { rule: "#e8ac14", before: 11 });
  label("FIELD NOTES     /     PILOT RESULTS                          02   /   02", { nextPage: true, rule: "#e8ac14", color: gold });
  heading("A place for every order", { size: 26, face: serif });
  paragraph("We labelled the shelves by order number. The printed receipt used the same two colours, so customers could step away from the till and collect their own cups.");
  await image("baristas", "The morning service team", 248);
  heading("Weekday mornings, 7–9 am", { color: gold });
  table([
    ["Measure", "Before", "After"],
    ["Median pickup time", "4m 12s", "2m 38s"],
    ["Orders per hour", "68", "83"],
    ["Remakes per 100 cups", "3.1", "2.2"],
  ], { widths: [50, 25, 25], header: charcoal, stripe: "#fff3cd", right: [1, 2] });
  paragraph("“I can finish a whole tray of drinks without stopping to find a customer.”", { face: serif, size: 16, color: gold, before: 14 });
  label("MARA     /     SHIFT LEAD");
  paragraph("Next month the team will repeat the trial on weekends, when families order more than one drink at a time.");
}

export async function progress({ label, title, heading, paragraph, table }: DocLayout) {
  const teal = "#006a70", sky = "#ddf4f1";
  label("LIGHTHOUSE    /    DELIVERY                              WEEK  07   OF   10", { rule: teal, color: teal });
  title("Harbour signs", { size: 44 });
  paragraph("●    ON TRACK                 42 of 60 signs installed", { size: 16, bold: true, color: teal, background: sky, inset: 12, spacing: 1.6 });
  paragraph("The west pier opened on Monday. Six volunteers tested the new route to the ferry. All six found the ticket hall without asking staff.", { size: 14 });
  heading("Milestones", { color: teal });
  table([
    ["Area", "Installed", "Owner", "Status"],
    ["West pier", "24 / 24", "Iris", "Complete"],
    ["Ticket hall", "12 / 16", "Ken", "In progress"],
    ["East gate", "6 / 20", "Jo", "Awaiting access"],
  ], { widths: [32, 19, 18, 31], header: teal, stripe: sky, emphasizeFirst: true, size: 12 });
  heading("What could delay us", { color: teal });
  paragraph("The east gate remains closed during the crane inspection. If access slips beyond June 11, the installers will finish the four ticket hall signs first.");
  heading("Next three actions", { color: teal });
  paragraph("Confirm the gate permit with port operations.   /   Jo, June 10", { checked: false });
  paragraph("Review the new map at wheelchair height.   /   Iris, June 11", { checked: false });
  paragraph("Order replacement fixings for the railings.   /   Ken, June 12", { checked: true });
  label("OWNER   /   IRIS LIN                           NEXT REVIEW    14 JUN", { color: teal, before: 12, rule: teal });
}

export async function friday({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const sand = "#eee4d6", brown = "#614435";
  label("FIELD JOURNAL    /    DESIGN                               12–16 OCT", { color: brown, rule: brown });
  title("Friday notes", { color: brown, face: serif, size: 41, bold: false });
  await image("swatch", "Colour swatches on the workbench", 204);
  paragraph("Our second paper proof arrived on Wednesday. The warm stock holds the red ink well, and the tiny map labels are finally legible.", { size: 15, face: serif, before: 5 });
  table([
    ["12 / 14", "3", "1"],
    ["Pages approved", "Readers interviewed", "Open question"],
  ], { widths: [1, 1, 1], header: sand, headerInk: brown, size: 13, color: brown });
  heading("One thing we learned", { size: 19, face: serif, color: brown });
  paragraph("Two readers folded the map along the same bus route. Moving that route 8 mm to the left keeps it visible after folding.");
  heading("On the desk next week", { size: 19, face: serif, color: brown });
  paragraph("Mon   /   Check the revised fold with readers.          Tue   /   Sign off the last two pages.");
  paragraph("Approval needed     Can we add a second proof for $80 before the print run?", { color: brown, background: sand, spacing: 1.6, inset: 12, bold: true });
}
