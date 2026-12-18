import { HorizontalAlign } from "@univerjs/core";
import type { DocLayout } from "./doc-layout";

export async function ceramics({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const rust = "#922914", cream = "#fcebdd";
  label("LOAM   /   PHOTOGRAPHY                                             ESTIMATE  018", { color: rust, rule: rust });
  await image("wheel", "A maker turning a red clay vessel", 412);
  label("STILL LIFE     /     CERAMICS     /     AUTUMN COLLECTION", { color: rust, before: 7 });
  title("Earth and fire", { size: 50, color: rust, face: serif });
  paragraph("A photographic proposal for Kiln House", { size: 21, face: serif });
  paragraph("Eight vessels, from wet clay to the first pour. We will photograph the collection in the workshop using window light and close views of the maker’s hands.", { color: "#582d24", size: 14, background: cream, spacing: 1.44, inset: 10 });
  label("PREPARED FOR LIN WU     /     8 AUGUST 2026", { before: 20, color: rust });
  label("LOAM   /   SCOPE OF WORK                                             02", { nextPage: true, color: rust, rule: rust });
  heading("Two days in the workshop", { face: serif, color: rust, size: 31 });
  paragraph("Day one follows a single vessel through throwing and trimming. On day two we photograph the finished pieces on linen, with an overhead view of each glaze.", { size: 14 });
  heading("Estimate", { color: rust });
  table([
    ["Work", "Delivery", "Fee"],
    ["Preproduction", "Shot list and lighting test", "$450"],
    ["Photography", "Two days on location", "$2,400"],
    ["Retouching", "24 finished photographs", "$960"],
    ["Total", "Before tax", "$3,810"],
  ], { widths: [30, 48, 22], header: rust, stripe: cream, emphasizeFirst: true, right: [2] });
  heading("Delivery schedule", { color: rust });
  paragraph("Aug 19   /   Approve the shot list and reserve the two shoot days.");
  paragraph("Aug 27   /   Select 24 frames from the contact sheets. Send one set of notes.");
  paragraph("Sep 04   /   Receive full-resolution TIFFs and web JPEGs by private transfer.");
  heading("To book", { color: rust });
  paragraph("Reply with the workshop address, a contact for access and the final list of glazes. We will confirm the light test and the number of pieces to bring.");
  label("hello@loam.example     /     ESTIMATE  018", { color: rust, rule: rust, before: 15 });
}

export async function campaign({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const red = "#be3918", ink = "#222026";
  label("CITRA    /    GROWTH TEAM                          SUMMER     2026", { color: red, rule: red });
  title("The summer launch", { size: 42, color: ink });
  await image("soda", "Orange soda in summer light", 286);
  paragraph("2,430 first orders", { size: 26, color: "#ffffff", bold: true, background: red, inset: 16, spacing: 1.45 });
  paragraph("The tasting cart accounted for just a quarter of spend. It brought in more first orders than either of the two paid channels.", { size: 15, color: ink, before: 5 });
  heading("How people found us", { color: red });
  table([
    ["Channel", "Spend", "New orders", "Cost per order"],
    ["Tasting cart", "$4,500", "960", "$4.69"],
    ["Short video", "$7,200", "840", "$8.57"],
    ["Search", "$6,300", "630", "$10.00"],
    ["All channels", "$18,000", "2,430", "$7.41"],
  ], { widths: [32, 20, 22, 26], header: ink, stripe: "#ffe8df", right: [1, 2, 3] });
  label("JUNE–AUGUST    /    Orders attributed to the first tracked visit.", { color: red, before: 10 });
  label("CITRA    /    REPEAT ORDERS                           02", { nextPage: true, color: red, rule: red });
  heading("Who came back?", { size: 35 });
  paragraph("31%", { size: 54, color: red, bold: true });
  paragraph("Of the 960 first-time customers at our cart, 298 placed another order within 30 days. At the station stop we sold out of the six-pack twice before noon.", { size: 16, face: serif });
  heading("September experiment", { color: red });
  paragraph("Move $1,200 from search to two Saturday tastings. Keep the six-pack price unchanged and use a different offer code for each stop.");
  table([
    ["Owner", "Action", "Due"],
    ["Aya", "Agree times with the station manager", "Sep 02"],
    ["Luis", "Print the two codes and test checkout", "Sep 04"],
    ["Tao", "Count second orders after 30 days", "Oct 16"],
  ], { widths: [21, 57, 22], header: red, stripe: "#ffe8df", emphasizeFirst: true });
  heading("Decision rule");
  paragraph("Book two more weekends only if first-order cost stays under $6 and the 30-day repeat rate stays above 28%.", { bold: true, background: "#ffe8df", spacing: 1.55, inset: 12 });
}

export async function consult({ label, title, heading, paragraph, table, serif }: DocLayout) {
  const teal = "#005660", salmon = "#b64133", peach = "#ffe4d8";
  paragraph("01    /    02", { size: 18, bold: true, color: salmon, align: HorizontalAlign.RIGHT, rule: teal, after: 46 });
  paragraph("■ ● ◢", { size: 48, color: teal, spacing: 1, after: 4 });
  paragraph("◥ ◒ ■", { size: 48, color: salmon, spacing: 1, after: 28 });
  title("A shorter wait", { size: 50, color: teal });
  paragraph("Service design proposal for Dockside Clinics", { size: 20, color: teal, face: serif, after: 36 });
  paragraph("The morning queue starts before reception opens. In six weeks we will test a simpler check-in at two clinics, then measure how long it takes each person to reach a nurse.", { size: 16, spacing: 1.36, after: 30 });
  table([
    ["Duration", "Pilot locations", "Fixed fee"],
    ["6 weeks", "2 clinics", "$24,000"],
  ], { widths: [32, 36, 32], header: teal, stripe: peach, size: 14 });
  label("ASSEMBLY    /    SERVICE DESIGN                                14 MAY 2026", { before: 40, color: teal });
  paragraph("02    /    02", { size: 18, bold: true, color: salmon, align: HorizontalAlign.RIGHT, rule: teal, nextPage: true });
  heading("Scope of work", { color: teal, size: 35 });
  paragraph("One desk at each clinic will keep the current process during the trial. We will compare the two queues at the same time of day.", { size: 15, face: serif });
  heading("01      Observe   /   Weeks 1–2", { color: salmon });
  paragraph("Shadow four morning shifts. Record arrival, check-in and first contact times without collecting names or medical details.");
  heading("02      Test   /   Weeks 3–4", { color: salmon });
  paragraph("Train one host per site to check appointment details at the door. Hand out numbered cards and observe where visitors still need help.");
  heading("03      Hand over   /   Weeks 5–6", { color: salmon });
  paragraph("Deliver a service map, a staffing rota and a short report comparing median wait times. Discuss the results with both reception teams.");
  table([
    ["Payment", "At kickoff", "On delivery"],
    ["Design team", "$9,600", "$14,400"],
  ], { widths: [36, 32, 32], header: teal, size: 12 });
  paragraph("To begin, send the names of the two site leads by May 28.", { background: peach, inset: 12, spacing: 1.7, bold: true });
}
