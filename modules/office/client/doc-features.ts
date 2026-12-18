import { HorizontalAlign } from "@univerjs/core";
import type { DocLayout } from "./doc-layout";

export async function encore({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const copper = "#8a4726", middle = HorizontalAlign.CENTER;
  label("MUSIC AT THE MILL     •     SERIES III     •     12 NOVEMBER", { color: copper, align: middle, rule: copper });
  title("The Evening Echo", { face: serif, size: 42, bold: false, align: middle });
  await image("concert", "Cellist on stage in the old mill", 280);
  heading("One cello, three rooms", { size: 23, face: serif, color: copper, align: middle });
  paragraph("How long does a single note last? Tonight, Mei Lu will play the same prelude in the courtyard, the boiler room and the main hall. Listen for the last trace of the low C as the audience walks from room to room.", { face: serif, size: 14, spacing: 1.3 });
  table([
    ["18:30    Courtyard", "19:00    Boiler room", "19:40    Main hall"],
    ["Prelude in G", "Songs for a small room", "Meet the musician"],
  ], { widths: [32, 36, 32], header: "#f7efe1", headerInk: copper, size: 11 });
  paragraph("Arrival   /   Enter from the canal path. The lift beside the box office serves all three venues. A printed programme is available at the door.", { before: 11 });
  label("THE MILL    /    24 Canal Walk                         music@mill.example", { color: copper, rule: copper });
}

export async function credits({ label, title, heading, paragraph, table, photo, serif }: DocLayout) {
  const ink = "#202123";
  const portrait = await photo("cast", "Studio portrait of Jun Ito", 192, 160, { after: 0 });
  table([[portrait, () => {
    title("Jun Ito", { size: 36, color: ink, after: 6 });
    label("STAGE   /   SCREEN   /   VOICE", { color: ink, rule: ink });
    paragraph("Tokyo & Kyoto    •    Japanese and English", { size: 12 });
    paragraph("jun@cast.example", { size: 12 });
  }]], { widths: [29, 71] });
  heading("Selected theatre", { rule: ink, before: 9 });
  table([
    ["Production", "Role", "Venue", "Year"],
    ["The Station Clock", "Conductor", "West Hall", "2026"],
    ["After the Snow", "Ken", "Harbour Stage", "2025"],
    ["The Orchard", "Doctor", "Studio Nine", "2024"],
  ], { widths: [34, 24, 28, 14], header: ink, stripe: "#eeeeee", size: 11, emphasizeFirst: true });
  heading("Screen & voice", { rule: ink });
  paragraph("Still Water    /    Supporting role, feature film directed by Ren Aki, 2025.");
  paragraph("Night Buses    /    Narrator for a six-part audio documentary, 2024.");
  heading("Training", { rule: ink });
  paragraph("Kanda Theatre School    /    Acting diploma, 2005–2008");
  paragraph("Movement for stage    /    Summer intensive with Rei Tan, 2024");
  heading("Skills and availability", { rule: ink });
  paragraph("Classical guitar, tenor voice and stage fencing. Available for touring from April. Showreel and voice samples on request.", { face: serif, size: 14 });
  label("REPRESENTATION     /     North Gate Artists                 casting@northgate.example", { before: 16 });
}

export async function neighbours({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const grass = "#28603c", lime = "#e1efb9";
  title("The Garden Post", { face: serif, color: grass, align: HorizontalAlign.CENTER, size: 41 });
  label("APRIL EDITION    •    EAST MEADOW RESIDENTS    •    NO. 17", { color: grass, align: HorizontalAlign.CENTER });
  await image("garden", "Daisies in the meadow", 235);
  paragraph("Saturday, April 18     /     Spring planting day", { color: grass, background: lime, size: 17, bold: true, spacing: 1.6, align: HorizontalAlign.CENTER });
  paragraph("We are turning the narrow strip beside the community hall into a pollinator garden. Meet at the green gate at 9 am for tea and a short demonstration.");
  table([
    ["When", "What’s happening", "Where"],
    ["09:00", "Collect tools and join a team", "Green gate"],
    ["09:30", "Plant lavender and clover", "South path"],
    ["11:30", "Swap spare seeds and cuttings", "Courtyard"],
  ], { widths: [18, 56, 26], header: grass, stripe: "#edf4df", emphasizeFirst: true });
  heading("Can you lend a hand?", { color: grass, face: serif });
  paragraph("We also need two people to label seedlings at the seated table in the hall. Write to garden@meadow.example to reserve a place or borrow gloves.");
  label("RAIN DATE     /     April 25                           COMMUNITY HALL    •    8 EAST ROAD", { color: grass, rule: grass });
}

export async function dispatch({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const honey = "#ffcb35", espresso = "#372319";
  label("THE DAILY CUP    /    NO. 09                           SEPTEMBER   2026", { rule: espresso, color: espresso });
  title("At the counter", { size: 42, color: espresso });
  await image("baristas", "Two baristas trying the new machine", 306);
  paragraph("From September 5, bring a friend for a Saturday tasting.", { color: espresso, background: honey, inset: 14, size: 16, bold: true, spacing: 1.7 });
  paragraph("We pulled our first shot on the new machine this morning. Come and try the same coffee brewed three ways. We have six seats at the counter and a notebook ready for each guest.", { face: serif, size: 14 });
  table([
    ["In the shop", "At home", "Next month"],
    ["Try the plum and cacao blend on the side bar.", "Pick up a dial card with your next bag of beans.", "Bring your own grinder to our October workshop."],
  ], { widths: [1, 1, 1], header: espresso, rowColors: [espresso,"#fff3d6"], size: 11 });
  heading("Reserve a seat", { size: 18, color: espresso });
  paragraph("Email cup@counter.example with a Saturday and the number of guests. Tastings begin at 10 am and last 45 minutes.", { rule: honey });
}
