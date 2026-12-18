import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { presentation } from "./slide-pages";

export async function evergreen() {
  const deck = presentation({
    name: "Willow   /   Delivery review", paper: "#eff2e6", ink: "#263b29", accent: "#ec8036", tint: "#d4e1c4", face: "Arial",
  });
  const cover = deck.start("Risk management", "#bac6a1", "Frame a delivery risk review for a public garden opening.");
  await cover.photo("moss", 0, 0, 960, 540);
  cover.shape(0, 0, 431, 185, "#203726");
  cover.text("Risk", 26, 12, 371, 47, { bold: true, color: "#fffaf5" });
  cover.text("management", 26, 80, 377, 47, { bold: true, color: "#fffaf5" });
  cover.shape(555, 440, 405, 100, "#f0f1df");
  cover.text("Garden opening   /   July", 585, 470, 344, 16, { color: "#203726", bold: true });

  deck.grid("What could delay the opening?", [
    ["Access", "The path needs a second survey.", "A wet week could delay it."],
    ["Plants", "Two species are still in transit.", "A substitute is available."],
    ["People", "Four shifts have one host only.", "Recruit two reserve guides."],
    ["Signs", "The final map is due on Friday.", "Print locally if it slips."],
  ], "Have each team lead add one more risk before deciding priorities.");
  deck.bars("Which delay would cost us most?", "Possible lost days if a delay occurs", [
    ["Path survey", 8, "8 days"],
    ["Plant order", 4, "4 days"],
    ["Map delivery", 2, "2 days"],
    ["Guide roster", 1, "1 day"],
  ], "Rescheduling the survey has the largest effect on opening day.", "These bars show impact alone. Discuss likelihood separately before assigning resources.");
  deck.list("Who owns each response?", ["Trigger", "Action", "Owner"], [
    ["Rain on Monday", "Use the survey reserve date", "Tao"],
    ["Order not shipped", "Confirm local alternatives", "Ana"],
    ["Unfilled rota", "Call reserve guides", "Ravi"],
    ["No map by noon", "Release a one-page guide", "Nora"],
  ], "Review the outstanding triggers at the start of each day.");
  await deck.feature(["Walk the route", "together"], "garden", "Decision   /   July 6", ["Check the entrance and paths.", "Record any stop conditions.", "Agree on a date to reassess."], "Ask the site lead for a written decision before publishing the opening hours.", true);
  return deck.pages;
}

export async function silverprint() {
  const deck = presentation({
    name: "East bank    /    Contact sheets", paper: "#f5f4f2", ink: "#171717", accent: "#827b70", tint: "#e2dfda", face: "Georgia",
  });
  const cover = deck.start("Photo selection", "#faf9f5", "Introduce an editorial series about the people inside a city building.");
  cover.shape(44, 72, 870, 1, "#242424");
  cover.text("East Bank", 42, 25, 325, 15, { face: "Georgia", italic: true });
  cover.text("PHOTOGRAPHS     /     2025–26", 645, 30, 281, 11, { bold: true });
  await cover.photo("cast", 582, 101, 329, 392);
  cover.text("SILVER", 37, 155, 512, 63, { face: "Georgia", bold: true });
  cover.text("PRINTS", 37, 240, 511, 63, { face: "Georgia", italic: true });
  cover.text("An office after hours    /    Rui Park", 42, 444, 492, 16);

  await deck.feature(["At the corner", "of King Street"], "facade", "I   /   Exterior", ["The first frame follows the line", "between the two façades.", "I came back just before dusk."], "Discuss the choice to leave the horizon outside the frame.", true);
  await deck.strip("Inside the building", [
    ["council", "01   Round table", "Window light   /   35 mm"],
    ["cast", "02   Jun at the door", "Available light   /   85 mm"],
  ], "Describe how a group portrait led to a quieter second sitting.");
  await deck.feature(["One last", "conversation"], "council", "II   /   Interior", ["The room falls quiet.", "One person leans forward.", "The window lights her hand."], "Point out the faces turned towards a single speaker and the shape of the dark foreground.");
  deck.close(["Six prints.", "One long wall."], "Pigment prints on cotton paper    /    Edition of ten", "For the full contact sheet    /    rui@eastbank.example", "Offer the installation plan and individual print dimensions after the viewing.");
  return deck.pages;
}

export async function millinery() {
  const deck = presentation({
    name: "Noa Ellis    /    Millinery", paper: "#231716", ink: "#fff1e8", accent: "#ef8955", tint: "#532d24", face: "Georgia",
  });
  const cover = deck.start("About me", "#a85439", "Introduce a designer who works between portraiture, textiles and millinery.");
  await cover.photo("milliner", 0, 0, 960, 540);
  const white = { color: "#fff9ec", bold: true };
  cover.text("A STUDIO PORTRAIT", 41, 220, 466, 13, white);
  cover.text("NOA ELLIS", 35, 259, 549, 58, white);
  cover.text("Hats for the stage and street", 40, 373, 523, 19, { color: white.color, face: "Georgia", italic: true });

  await deck.feature(["It starts with", "a silhouette."], "swatch", "01   /   My practice", ["I draw the outline in one line.", "Then I cut it in paper and", "check the shadow it makes."], "Show the first sketch next to the paper model.");
  await deck.strip("A few recent collaborations", [
    ["concert", "Evening suite", "Costume for a recital"],
    ["fashion", "Rose study", "Styling for a lookbook"],
    ["milliner", "Afterglow", "A wide-brimmed felt hat"],
  ], "Explain how a stage brief differs from the needs of a fashion shoot.");
  deck.list("How I take a commission", ["Stage", "What we decide", "When"], [
    ["Conversation", "Setting, movement and budget", "Week 1"],
    ["Fitting", "Shape, materials and finish", "Week 2"],
    ["Delivery", "Final piece and storage box", "Week 4"],
  ], "The schedule assumes one fitting. Agree on travel and additional fittings before ordering materials.");
  await deck.feature(["Let’s talk", "about your idea"], "milliner", "Studio visits", ["Please bring one reference", "and a date for the first fitting.", "noa@millinery.example"], "Invite the audience to see the samples and ask about the available colours.", true);
  return deck.pages;
}

export async function plotline() {
  const deck = presentation({
    name: "Story room   /   Workshop", paper: "#fff1e6", ink: "#401a22", accent: "#e16844", tint: "#f4d1c7", face: "Georgia",
  });
  const cover = deck.start("Writing workshop", "#fff1e6", "Introduce a short exercise on writing a fair surprise.");
  const ink = "#401a22", coral = "#de775a";
  cover.dot(8, 11, 76, "#f8d6c4");
  cover.dot(554, 93, 393, "#f9d8c4");
  cover.text("How to write", 39, 150, 524, 49, { face: "Georgia", bold: true, color: ink });
  cover.text("a plot twist", 39, 222, 514, 49, { face: "Georgia", bold: true, color: ink });
  cover.text("A 25-minute writing workshop", 43, 362, 488, 16, { color: ink });
  cover.shape(646, 111, 210, 153, ink);
  cover.shape(651, 116, 200, 145, "#fffdf4");
  [0, 1, 2].forEach(i => cover.shape(678, 148 + i * 19, i === 2 ? 70 : 135, 4, ink));
  cover.shape(596, 221, 311, 158, ink, ShapeTypeEnum.RoundRect);
  cover.shape(604, 230, 295, 140, "#75909a", ShapeTypeEnum.RoundRect);
  cover.shape(610, 216, 283, 20, ink);
  cover.dot(727, 214, 41, coral);
  [0, 1].forEach(row => {
    for (let col = 0; col < 8; col++) cover.dot(628 + col * 33, 271 + row * 32, 22, "#fffdf4");
  });
  cover.shape(672, 339, 161, 16, ink, ShapeTypeEnum.RoundRect);

  await deck.feature(["A key under", "the mat"], "reading", "Part one   /   Read", ["“I put the key where she’d", "always left it. By morning", "the house was empty.”"], "Ask who the narrator is and why the key matters. Keep the opening visible for a minute.");
  deck.grid("Plant a clue in plain sight", [
    ["01   First reading", "Someone is coming home.", "The key will let her in."],
    ["02   The clue", "The narrator knows the hiding", "place without being told."],
    ["03   A second reading", "Someone is moving out.", "The narrator is handing it back."],
    ["04   The test", "Read the opening again.", "Does every detail still work?"],
  ], "Ask for a different explanation of the same key. Do not change the opening sentence.");
  deck.list("Write your version", ["Time", "Exercise", "Format"], [
    ["5 minutes", "Pick an everyday object", "Solo"],
    ["8 minutes", "Write the scene two ways", "Solo"],
    ["7 minutes", "Ask which detail gave it away", "Pairs"],
    ["5 minutes", "Keep one clue and revise", "Solo"],
  ], "Give a two-minute warning before the paired reading.");
  deck.close(["Surprise us", "with one detail."], "Read your final three lines aloud. Leave the clue unexplained.", "Story room    /    Next session    •    Dialogue", "Invite volunteers to read. Ask listeners to name the line that changed their interpretation.");
  return deck.pages;
}
