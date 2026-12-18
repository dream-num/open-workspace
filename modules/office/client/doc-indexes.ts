import type { DocLayout } from "./doc-layout";

export async function handbook({ label, title, heading, paragraph, table, photo }: DocLayout) {
  const red = "#932f25", peach = "#fceae1", ink = "#2b2726";
  label("CORNERSTONE    /    OUR COMPANY                            MAINTAINED BY PEOPLE OPS", { color: red, rule: red });
  title("Start here.", { color: ink, size: 42 });
  paragraph("Find the person who can help, the rules we work by and the tools you need in your first week.", { size: 15 });
  const office = await photo("atelier", "Designers at the shared project table", 127, 245);
  const library = await photo("reading", "The reference library", 127, 245);
  const park = await photo("garden", "Flowers from the staff garden", 127, 245);
  table([
    ["01   Our team", "02   How we work", "03   Studio life"],
    [office, library, park],
    ["Teams and responsibilities", "Requests and expenses", "Clubs and volunteer days"],
    ["Owner    /    Ari", "Owner    /    Nico", "Owner    /    Bo"],
  ], { widths: [1, 1, 1], header: ink, stripe: peach, size: 12 });
  heading("Who can help?", { color: red });
  table([
    ["I need to…", "First step", "Contact"],
    ["Join a project", "Ask the lead for the shared folder", "studio@corner.example"],
    ["Claim a travel cost", "Send the receipt and project number", "pay@corner.example"],
    ["Reserve the workshop", "Choose an open slot in the calendar", "space@corner.example"],
  ], { widths: [25, 44, 31], header: peach, headerInk: red, stripe: "#faf6f3", size: 12 });
  heading("Your first week", { color: red });
  paragraph("Meet your buddy for a walk around the studio.", { checked: true });
  paragraph("Bring an example of your work to Thursday’s show and tell.", { checked: false });
  paragraph("Found something out of date? Send the heading and correction to the section owner.", { background: peach, color: ink, spacing: 1.75, inset: 10, before: 9 });
}

export async function teatime({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const pine = "#173e35", aqua = "#e3f3ef", custard = "#fff2cf";
  await image("matcha", "Matcha in a stoneware bowl", 185);
  title("The Sunday edit", { color: pine, face: serif, size: 38 });
  label("TEA NOTES    /    EDITORIAL DESK                              ISSUE 18    /    07 JUNE", { color: pine, rule: pine });
  paragraph("This week’s question     Can a cup of tea taste sweeter at a lower temperature?", { background: custard, bold: true, inset: 14, spacing: 1.9 });
  heading("On the way to print", { color: pine });
  table([
    ["Story", "Format", "Owner", "Status", "Due"],
    ["Same leaves, three brews", "Photo essay", "Nat", "In review", "Jun 3"],
    ["Tea at the market", "Interview", "Ari", "Drafting", "Jun 4"],
    ["A cold cup for summer", "Recipe", "Lu", "Ready", "Jun 5"],
  ], { widths: [36, 19, 12, 19, 14], header: pine, stripe: aqua, size: 12 });
  heading("Before we send", { color: pine });
  paragraph("Check the brewing times against the kitchen log.", { checked: true });
  paragraph("Get the shop owner’s approval for the interview photo.", { checked: false });
  paragraph("Test links and the plain-text version on a phone.", { checked: false });
  heading("Monday morning", { color: pine });
  table([
    ["Reader response", "Next edition"],
    ["Count replies asking for a cold brew guide. Save the most common question here.", "Ask Lu to photograph the ice sizes she uses. Compare clear and cloudy cubes."],
  ], { widths: [1, 1], header: aqua, headerInk: pine, rowColors: [aqua, custard], size: 12 });
}

export async function studyroom({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const blue = "#24547c", wave = "#e2f2fc";
  await image("sea", "Study desk with a view across the bay", 165);
  title("My semester by the sea", { color: blue, face: serif, size: 35 });
  label("MARINE STUDIES   /   TERM 02                             FIELD WEEK   04", { color: blue, rule: blue });
  heading("Due this week", { color: blue });
  table([
    ["Date", "Course", "Submission", "Status"],
    ["Mon 12", "Coastal ecology", "Transect notes and a map", "Submitted"],
    ["Wed 14", "Statistics", "Salinity scatter plot", "Peer review"],
    ["Fri 16", "Field writing", "600 words on a changing shoreline", "Drafting"],
  ], { widths: [16, 23, 40, 21], header: blue, stripe: wave, size: 12 });
  heading("Reading desk", { color: blue });
  table([
    ["Coastal ecology", "Statistics", "Field writing"],
    ["Tidal pools   /   Chapter 3", "Sampling   /   Seminar 6", "Harbour voices   /   Essay 2"],
    ["How does depth affect cover?", "Are the samples independent?", "Who speaks first in the piece?"],
  ], { widths: [1, 1, 1], header: wave, headerInk: blue, stripe: wave, size: 12 });
  heading("Before Friday’s field trip", { color: blue });
  paragraph("Book a seat on the 07:30 bus and check the meeting point.", { checked: true });
  paragraph("Print two blank maps and borrow a waterproof notebook.", { checked: false });
  paragraph("Ask Prof. Sen if the photographs need a scale marker.", { checked: false });
  paragraph("Office hours    /    Wednesday 14:00–15:00     •     Room 14, Ocean Building", { color: blue, background: wave, bold: true, before: 10, inset: 13, spacing: 1.8 });
}

export async function palette({ label, title, heading, paragraph, table, photo, serif }: DocLayout) {
  const ink = "#43384b", berry = "#77365c";
  label("EDIT 03   /   TEXTURE AND LIGHT                           NORTH MARKET    •    SEPTEMBER", { rule: ink, color: berry });
  title("Colours of a Sunday market", { face: serif, color: ink, size: 34 });
  paragraph("Use one cool colour for the walls and one bright accent for the stall numbers. Check both under the fabric canopy.", { size: 14 });
  const warm = await photo("soda", "Citrus bottle and rose wall", 172, 182);
  const sky = await photo("sea", "Blue water", 172, 182);
  const clay = await photo("wheel", "Terracotta on a wheel", 172, 182);
  const green = await photo("matcha", "A bowl of green tea", 172, 182);
  table([
    ["01   Rose", "02   Tide", "03   Clay", "04   Moss"],
    [warm, sky, clay, green],
    ["Bottle shoot", "Studio window", "Pottery visit", "Kitchen test"],
    ["Lift the shadows", "Keep the horizon", "Use on uncoated paper", "Soften the contrast"],
  ], { widths: [1, 1, 1, 1], header: "#fae7ee", headerInk: berry, rowColors: ["#fae7ee", "#ffffff", "#e7f2ff", "#eef4de"], color: ink, size: 11 });
  heading("Shortlist", { color: berry, size: 20 });
  paragraph("Tide    /    Test a large swatch against the tent fabric.", { checked: false });
  paragraph("Rose    /    Make one number plate at actual size.", { checked: false });
  paragraph("Clay    /    Keep a paper sample in the print folder.", { checked: true });
  heading("Critique notes", { color: berry });
  paragraph("Rose looked red at sunset. We will photograph the next test at noon and at six before committing to the full set of plates.", { background: "#fff1d6", color: ink, inset: 12, spacing: 1.45 });
  label("IMAGES    /    IN-HOUSE STUDIES                            NEXT REVIEW    /    22 AUGUST", { color: ink, rule: ink, before: 14 });
}
