import { HorizontalAlign } from "@univerjs/core";
import type { DocLayout } from "./doc-layout";

export async function operating({ label, title, heading, paragraph, table }: DocLayout) {
  const cobalt = "#1437b6", ice = "#eaf2ff", white = "#ffffff";
  paragraph("NORTHLINE    /    SERVICE OPERATIONS                          09   /   2026", { background: cobalt, color: white, bold: true, inset: 16, spacing: 2, after: 0 });
  title("September in review", { color: white, size: 35, inset: 16, spacing: 1.7, background: cobalt, after: 0 });
  paragraph("Customer support   /   Three service centres", { color: white, background: cobalt, inset: 16, spacing: 1.8, after: 21 });
  table([
    ["4,860", "94%", "12 min"],
    ["Cases closed", "Resolved in a day", "First reply"],
  ], { widths: [1, 1, 1], header: ice, headerInk: cobalt, color: cobalt, size: 14 });
  heading("More cases closed on the first day", { color: cobalt, size: 21 });
  paragraph("A second person now covers the early shift at North Quay. Across all three centres, the share of cases resolved in a day rose from 89% to 94%.", { size: 13 });
  table([
    ["Centre", "Cases", "Same day", "First reply"],
    ["North Quay", "1,800", "96%", "10 min"],
    ["South Park", "1,560", "94%", "11 min"],
    ["Hill Street", "1,500", "92%", "15 min"],
  ], { widths: [32, 18, 25, 25], header: cobalt, stripe: ice, right: [1, 2, 3], size: 11 });
  heading("October capacity", { color: cobalt });
  paragraph("Hill Street handled 38% of its tickets between noon and 2 pm. For the first two weeks of October we will move one late shift forward by two hours.");
  paragraph("Target     Keep first replies under 12 minutes at all three sites.", { background: ice, color: cobalt, inset: 13, bold: true, spacing: 1.7 });
  label("REPORT OWNER    /    FAYE LIN                           REVIEW     15 OCT", { color: cobalt, rule: cobalt });
}

export async function invitation({ title, paragraph, image, serif }: DocLayout) {
  const ink = "#3e315b", lavender = "#eae3f7", middle = HorizontalAlign.CENTER;
  paragraph("V    /    VISTA     •     ARCHITECTURE                              OPEN HOUSE", { color: ink, background: lavender, spacing: 2, inset: 11, bold: true });
  await image("sea", "Writing desk overlooking the sea", 204);
  title("A morning by the sea", { size: 36, face: serif, color: ink, align: middle, bold: false, before: 9 });
  paragraph("Friday 12 June 2026     /     10 am – 12 pm", { align: middle, bold: true, color: ink, rule: ink, after: 22 });
  paragraph("Dear Kira,", { size: 13, face: serif });
  paragraph("Please join us for a first look at the new reading rooms at West Bay. Your early sketches of the harbour helped us choose where to place every desk. We would love to show you the view in person.", { size: 14, face: serif, spacing: 1.35 });
  paragraph("Meet us for coffee on the terrace at ten. The architects will lead a short walk through the building at half past ten, followed by lunch in the courtyard.", { size: 14, face: serif, spacing: 1.35 });
  paragraph("With thanks,   Jo Hart     /     Studio Director", { italic: true, face: serif, size: 14, before: 5, color: ink });
  paragraph("RSVP by June 2   /   hello@vista.example   /   6 West Bay Walk", { align: middle, color: ink, background: lavender, bold: true, spacing: 1.8, before: 16 });
}

export async function graduatecv({ label, title, heading, paragraph, table, photo }: DocLayout) {
  const denim = "#23468b", mist = "#e6efff";
  const portrait = await photo("graduate", "Portrait of Lin Yu", 162, 147, { after: 0 });
  table([[() => {
    title("Lin Yu", { color: denim, size: 38, after: 7 });
    label("INDUSTRIAL DESIGN    /    CLASS OF 2026", { color: denim, rule: denim });
    paragraph("Shanghai    •    lin@example.com    •    lin.design.example", { size: 11 });
  }, portrait]], { widths: [73, 27] });
  paragraph("I design tools for small kitchens. My final project is a measuring cup that can be read from above, tested in six shared apartments.", { size: 14, spacing: 1.4 });
  heading("Selected projects", { color: denim, rule: denim, size: 17 });
  table([
    ["Project", "What I did"],
    ["Tilt   /   2026", "Tested four handle angles with 18 home cooks. Built a working prototype and a production drawing."],
    ["Carry   /   2025", "Designed a folding tray for a campus café. Cut the number of parts from nine to five after a workshop trial."],
  ], { widths: [27, 73], header: mist, headerInk: denim, emphasizeFirst: true, size: 12 });
  heading("Experience", { color: denim, size: 17 });
  paragraph("Product intern    /    Acre Home                          Jun–Aug 2025", { bold: true });
  paragraph("Made foam models and photographed grip tests. The team used my comparison sheets to select two handles for tooling.");
  heading("Education and skills", { color: denim, size: 17 });
  paragraph("East Lake College    /    BDes in Industrial Design, 2022–2026");
  paragraph("CAD modelling    •    Workshop prototyping    •    Interviewing in Mandarin and English", { size: 11, bold: true, color: denim, rule: denim });
}

export async function finance({ label, title, heading, paragraph, table }: DocLayout) {
  const navy = "#183651", teal = "#086a6a", light = "#e3f3f0";
  label("HARBOR WORKS    /    FINANCE                         Q3    •    2026", { color: navy, rule: navy });
  title("Quarterly results", { color: navy, size: 35 });
  paragraph("Gross margin rose three points to 42%.", { color: teal, size: 18, bold: true });
  table([
    ["$1.50m", "$630k", "$275k"],
    ["Revenue", "Gross profit", "Operating income"],
  ], { widths: [1, 1, 1], header: teal, rowColors: [teal, light], color: navy, size: 13 });
  heading("Income statement", { color: navy });
  table([
    ["USD, thousands", "Q2", "Q3", "Change"],
    ["Revenue", "1,200", "1,500", "+300"],
    ["Cost of goods sold", "732", "870", "+138"],
    ["Gross profit", "468", "630", "+162"],
    ["Operating costs", "316", "355", "+39"],
    ["Operating income", "152", "275", "+123"],
  ], { widths: [40, 20, 20, 20], header: navy, stripe: "#eff4f9", right: [1, 2, 3], emphasizeFirst: true });
  heading("What drove the change", { color: navy, size: 17 });
  paragraph("Repeat orders made up 60% of sales. Longer production runs reduced setup time, offsetting a rise in freight costs.");
  heading("Cash position", { color: navy, size: 17 });
  paragraph("Opening cash of $420k plus receipts of $1,345k and payments of $1,220k left $545k at quarter end. The largest outstanding invoice is due October 12.");
  paragraph("Next review     Confirm the October collection before the equipment deposit.", { color: teal, bold: true, inset: 10, background: light, spacing: 1.65 });
}
