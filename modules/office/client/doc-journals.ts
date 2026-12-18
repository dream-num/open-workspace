import { HorizontalAlign } from "@univerjs/core";
import type { DocLayout } from "./doc-layout";

export async function reflection({ label, title, heading, paragraph, table, serif }: DocLayout) {
  const nut = "#73442b", gilt = "#a57234", oat = "#f9f1e4", centre = HorizontalAlign.CENTER;
  label("J A N U A R Y       —       D E C E M B E R", { align: centre, color: nut, rule: gilt });
  title("A year worth keeping", { color: nut, size: 38, face: serif, align: centre, before: 16 });
  paragraph("2026     /     Notes from the last twelve months", { color: nut, italic: true, align: centre, face: serif, size: 16, rule: gilt, after: 23 });
  paragraph("“The best part of the year was the hour we set aside for each other every Sunday.”", { color: nut, background: oat, size: 15, spacing: 2, align: centre, face: serif });
  heading("A few moments I want to remember", { color: nut, face: serif, size: 22 });
  table([
    ["Season", "One moment", "Why it stayed with me"],
    ["Spring", "Made a table from offcuts", "A neighbour showed up with tools."],
    ["Summer", "Took the sleeper train north", "We spent the whole trip talking."],
    ["Autumn", "Started Sunday soup", "The group grew from two to eight."],
    ["Winter", "Recorded a family story", "I heard my grandfather sing again."],
  ], { widths: [17, 38, 45], header: nut, stripe: oat, size: 12 });
  heading("What I learned", { color: nut, face: serif, size: 22 });
  paragraph("A standing invitation takes less effort than a fresh plan each week. The people who came most often were the ones who could arrive late.", { face: serif, size: 15 });
  heading("Into the new year", { color: nut, face: serif, size: 22 });
  paragraph("Thank the people who opened their homes this year.", { checked: true });
  paragraph("Pick the first three Sundays and send an invitation.", { checked: false });
  label("WORD FOR NEXT YEAR      /      GATHER", { color: nut, align: centre, before: 15, rule: gilt });
}

export async function intentions({ label, title, heading, paragraph, table, banner, serif }: DocLayout) {
  const russet = "#8f4229", sand = "#fbefe0";
  banner("dunes", "Sunrise over three ochre hills", 155);
  title("A slower year outdoors", { size: 38, face: serif, color: russet });
  label("2027   /   INTENTIONS                             FIRST REVIEW    /    MARCH 31", { color: russet, rule: russet });
  table([
    ["36 mornings", "12 sketches", "4 new trails"],
    ["Three walks each month", "One drawing each month", "One unfamiliar route each quarter"],
  ], { widths: [1, 1, 1], header: sand, headerInk: russet, color: russet, size: 13 });
  heading("A plan for each season", { color: russet, face: serif, size: 22 });
  table([
    ["Quarter", "My starting point", "A habit to practise"],
    ["Winter", "The canal path before work", "Pack gloves the night before"],
    ["Spring", "The orchard on the first bus", "Invite a friend once a month"],
    ["Summer", "The shaded path around the lake", "Leave early and draw at the jetty"],
    ["Autumn", "The hill above the reservoir", "Label each sketch with the date"],
  ], { widths: [19, 40, 41], header: russet, stripe: sand, size: 12 });
  heading("January, one morning at a time", { color: russet, face: serif, size: 21 });
  paragraph("Jan 03     Canal bridge at sunrise. Made a five-minute sketch.", { checked: true });
  paragraph("Jan 17     Try the west bank and take a longer pause.", { checked: false });
  paragraph("Jan 31     Choose a favourite spot to revisit in spring.", { checked: false });
  paragraph("At the end of the month     Which walk did I look forward to, and what made it possible?", { color: russet, inset: 12, before: 10, spacing: 1.65, background: sand });
}

export async function outline({ label, title, heading, paragraph, table, serif }: DocLayout) {
  const ink = "#282522", stone = "#f2efe9", red = "#993727";
  label("A SHORT STORY    /    OUTLINE 02                         DRAFT    •    6,000 WORDS", { rule: ink });
  title("The last ferry", { size: 44, face: serif, color: ink });
  paragraph("A ticket clerk recognises her brother in a photograph mailed from an island he left twenty years ago.", { size: 17, face: serif, italic: true, background: stone, inset: 12, spacing: 1.45 });
  heading("Cast of characters", { face: serif, size: 22 });
  table([
    ["Name", "What they want", "What they hide"],
    ["Mara   /   Clerk", "To find the sender before the last boat", "She wrote the address herself."],
    ["Ivo   /   Pilot", "To leave the island by midnight", "He knows who took the picture."],
  ], { widths: [22, 37, 41], header: ink, stripe: stone, size: 12 });
  heading("Three turning points", { face: serif, size: 22 });
  table([
    ["I     The envelope", "II     The crossing", "III     The darkroom"],
    ["Mara sees a familiar blue coat on the pier in the photograph.", "Ivo admits the picture was printed yesterday. The crossing takes an hour.", "The original negative shows who stood just outside the print."],
  ], { widths: [1, 1, 1], header: stone, headerInk: red, size: 12 });
  heading("Scene 04    /    Engine room", { face: serif, size: 22 });
  paragraph("The pilot needs both hands to restart the engine. Mara has one minute to open his bag. End the scene with the smell of developing fluid.");
  paragraph("Plant the blue coat in the opening scene.", { checked: true });
  paragraph("Decide which character will see the negative first.", { checked: false });
  label("OPEN QUESTION    /    WHY DID THE SENDER WAIT TWENTY YEARS?", { color: red, before: 14, rule: red });
}

export async function timetable({ title, heading, paragraph, table }: DocLayout) {
  const plum = "#523a60", peach = "#ffeddf", mint = "#e6f5ee", blue = "#e9f2ff", lilac = "#f3ecf9";
  paragraph("DESIGN SCHOOL    /    SEPTEMBER    •    WEEK 04", { color: plum, background: peach, inset: 12, spacing: 2, bold: true });
  title("My class timetable", { size: 36, color: plum });
  paragraph("Morning classes start at 09:00. Leave ten minutes to walk between North Hall and the workshop.", { size: 14 });
  table([
    ["Time", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
    ["09:00", "Drawing", "Type", "Drawing", "Research", "Type"],
    ["10:30", "Critique", "Reading", "Workshop", "Library", "Seminar"],
    ["12:00", "Lunch", "Lunch", "Lunch", "Lunch", "Lunch"],
    ["13:00", "Studio A", "Research", "Studio A", "Type lab", "Workshop"],
    ["15:00", "Tutorial", "Sketching", "Library", "Critique", "Open studio"],
  ], { widths: [13, 17, 17, 19, 17, 17], header: plum, rowColors: [plum, lilac, blue, peach, mint, lilac], emphasizeFirst: true, size: 12 });
  heading("Rooms and reminders", { color: plum });
  table([
    ["Place", "Classes", "Bring"],
    ["North Hall 3", "Drawing and critique", "Sketchbook and clips"],
    ["Print lab", "Type and type lab", "Apron and proof paper"],
    ["Workshop B", "Workshop and studio", "Student pass and project box"],
  ], { widths: [25, 33, 42], header: blue, headerInk: plum, stripe: lilac, size: 12 });
  heading("This week’s deadlines", { color: plum });
  paragraph("Monday     Book a tutorial slot by 11 am.", { checked: true });
  paragraph("Thursday   Submit a proof before the lab closes.", { checked: false });
  paragraph("Friday       Leave the finished model in Studio A.", { checked: false });
  paragraph("Next assessment     /     October 8    •    09:30     /     Bring six drawings to North Hall 3.", { color: plum, background: peach, bold: true, before: 8, inset: 11, spacing: 2 });
}
