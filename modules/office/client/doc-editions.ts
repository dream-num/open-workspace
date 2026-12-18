import { HorizontalAlign } from "@univerjs/core";
import type { DocLayout } from "./doc-layout";

export async function formal({ label, heading, paragraph, serif }: DocLayout) {
  const pine = "#144f53", brass = "#966e3f";
  paragraph("F  /  P                    Finch & Park", { size: 29, bold: true, face: serif, color: pine, rule: brass });
  label("ARCHITECTS     •     URBAN DESIGN                        REF   FP–2603–07", { color: brass, before: 4, after: 32 });
  paragraph("18 March 2026", { align: HorizontalAlign.RIGHT, color: pine });
  paragraph("Ms Nina Park", { bold: true });
  paragraph("Facilities Director, Eastbank Library", { after: 3 });
  paragraph("72 Orchard Lane, Eastbank", { after: 22 });
  heading("Reading room survey", { color: pine, size: 19, face: serif });
  paragraph("Dear Ms Park,", { before: 12 });
  paragraph("Thank you for showing our team around the library last week. I am writing to confirm our visit to the east reading room on Tuesday, March 24, from 8 to 10 am.", { size: 13, face: serif, spacing: 1.4 });
  paragraph("Two surveyors will measure the window bays and mark the positions of the existing outlets. We can complete the work before the room opens. The desks and shelving can stay in place.", { size: 13, face: serif, spacing: 1.4 });
  paragraph("Please let us know who can meet us at the side entrance. We will send you a scale drawing and a list of any open questions by March 27.", { size: 13, face: serif, spacing: 1.4, after: 23 });
  paragraph("Yours sincerely,", { face: serif });
  paragraph("Iris Finch", { face: serif, italic: true, color: pine, size: 23, after: 2 });
  paragraph("Project Architect", { color: pine });
  label("FINCH & PARK     /     16 WATER STREET                        studio@fp.example", { rule: brass, before: 28, color: pine });
}

export async function decision({ label, title, heading, paragraph, table }: DocLayout) {
  const lemon = "#ffed9d", ink = "#272414";
  label("OPERATIONS    /    DECISION  014                         BY  5 MAY", { rule: ink });
  title("A later closing time?", { size: 35, color: ink });
  paragraph("Request     Approve a four-week trial of late Thursdays at the market hall.", { size: 15, bold: true, background: lemon, spacing: 1.55, inset: 12 });
  heading("01     What we know", { size: 17, before: 19 });
  paragraph("At 6 pm the hall closes just as commuters arrive. Over three Thursdays we counted 94 people at the locked doors. Seven vendors volunteered to stay until 8 pm.");
  heading("02     Options and trade-offs", { size: 17 });
  table([
    ["Option", "Extra cost", "Trade-off"],
    ["Keep current hours", "$0", "No evening access"],
    ["Four Thursdays", "$1,280", "Requires one extra shift"],
    ["Every weekday", "$6,400", "Too few vendors on Mondays"],
  ], { widths: [32, 22, 46], header: ink, stripe: "#fff5cc", emphasizeFirst: true });
  heading("03     Recommendation", { size: 17 });
  paragraph("Test Thursdays first. With seven vendors the trial costs $46 per vendor per evening, rounded up. Count entries from 6 to 8 pm and collect a one-minute survey from each stall.");
  paragraph("Continue only if at least 40 visitors come each evening and five vendors ask to stay open.", { bold: true, color: ink });
  paragraph("Decision     □ Approve     □ Revise     □ Decline           Owner     Lee Chen", { background: lemon, inset: 12, bold: true, spacing: 1.8, before: 14 });
}

export async function forest({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const deep = "#0b3e33", mint = "#b8f2da";
  paragraph("BASIN    /    WATERSHED TRUST                           IMPACT   2026", { bold: true, size: 11, color: mint, background: deep, inset: 13, spacing: 1.6, after: 0 });
  await image("river", "River running through a dense forest", 418);
  title("Room for a river", { color: deep, size: 43, face: serif, bold: false });
  paragraph("A year of riverbank restoration", { size: 21, color: deep, rule: "#56af90", after: 19 });
  paragraph("Along the upper reach, 86 volunteers and four farms replanted eroded banks. This report follows the first 1,200 saplings through a summer of low rainfall.", { size: 15, face: serif });
  label("FIELD SURVEY   /   NORTH FORK                         OCTOBER 2026", { color: deep, before: 18 });
  label("BASIN    /    FIELD RESULTS                         02    /    02", { nextPage: true, rule: deep });
  heading("Where saplings survived", { color: deep, size: 27, face: serif });
  paragraph("84%   /   1,008 living trees in September", { color: deep, size: 19, bold: true, spacing: 1.7, background: mint, inset: 12 });
  paragraph("Every planting area received the same mix of native willow and alder. Trees in the exposed bend struggled after two weeks of high temperatures.", { size: 14 });
  table([
    ["Section", "Planted", "Alive", "Survival"],
    ["Shaded bank", "500", "450", "90%"],
    ["Farm edge", "400", "348", "87%"],
    ["Exposed bend", "300", "210", "70%"],
    ["All sections", "1,200", "1,008", "84%"],
  ], { widths: [37, 21, 21, 21], header: deep, stripe: "#e2f4eb", right: [1, 2, 3], size: 12 });
  heading("Next planting season", { color: deep });
  paragraph("Replace the 90 lost trees at the bend first. Test coir mulch on half of the new trees. Photograph each plot monthly from the same marker post.");
  heading("How we counted", { color: deep });
  paragraph("In March we tagged each sapling. In September, teams revisited each tag and recorded live shoots. Missing trees count as losses. Seedlings that grew on their own are outside this count.");
  label("DATA   /   North Fork planting register   •   Updated 30 Sep 2026", { before: 16, color: deep, rule: deep });
}

export async function yearbook({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const yellow = "#ffdc00", black = "#20201d";
  paragraph("●        ◒", { color: black, background: yellow, size: 68, bold: false, spacing: 1.7, align: HorizontalAlign.CENTER, after: 0 });
  paragraph("◐             ○", { color: yellow, background: black, size: 59, spacing: 1.6, align: HorizontalAlign.CENTER });
  title("Good things in pairs", { size: 38, color: black, before: 28 });
  paragraph("TANDEM    /    STUDIO YEARBOOK  2026", { bold: true, color: black, rule: black, size: 14, after: 23 });
  paragraph("A printer and a poet. An architect and a dancer. We paired people who had never shared a brief and gave them a month to make something together.", { size: 17, face: serif });
  table([
    ["12", "24", "6"],
    ["Commissions", "Collaborators", "Exhibitions"],
  ], { widths: [1, 1, 1], header: yellow, headerInk: black, color: black, size: 16 });
  label("TANDEM    /    SELECTED WORK                          02", { rule: black, nextPage: true });
  heading("A colour for each sound", { size: 29 });
  await image("swatch", "Samples selected for the concert programme", 220);
  paragraph("01      PROGRAMME     /     Ink and air", { bold: true, background: yellow, spacing: 1.6, inset: 12 });
  paragraph("A composer and a printmaker made a foldout score for the spring concert. The audience followed the cello line in blue and the percussion in pink.");
  paragraph("02      INSTALLATION     /     Footprints", { bold: true, background: yellow, spacing: 1.6, inset: 12 });
  paragraph("A dancer traced the steps of a short solo on a warehouse floor. An architect turned the marks into a plan for seats and movable lights.");
  heading("What we will keep");
  paragraph("Every pair got one day to swap jobs. Next year we will make that the first day and open it to students.");
}
