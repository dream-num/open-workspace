import { ink, notes, paper, type Surface } from "./board-layout";

export function businessmodel(s: Surface) {
  const { label, group, note } = s;
  label("Business model", 28, 13, 700, 36, ink, true);
  label("PILOT   /   THE NEIGHBORHOOD REPAIR CLUB", 692, 43, 456, 12, ink, true);
  const blocks = [
    ["Partners", 34, 106, 207, 352, "#ffd2cb", "Bike shops", "Libraries"],
    ["Activities", 254, 106, 207, 169, "#ffe5c3", "Weekly repairs"],
    ["Resources", 254, 287, 207, 171, "#ffef9e", "Tool library"],
    ["Value", 474, 106, 207, 352, "#b6efcf", "Local help", "Less waste"],
    ["Relationships", 694, 106, 207, 169, "#c5e5fb", "Open evenings"],
    ["Channels", 694, 287, 207, 171, "#c8d1ff", "Local bulletin"],
    ["Customers", 914, 106, 207, 352, "#e2cef7", "Commuters", "New cyclists"],
    ["Cost structure", 34, 472, 537, 170, "#e2e8ea", "Room hire", "Replacement parts", "Insurance"],
    ["Revenue streams", 584, 472, 537, 170, "#d9f0eb", "Annual passes", "Day tickets", "Donations"],
  ] as const;
  blocks.forEach(([title, x, y, w, h, color, ...items]) => {
    group(title, x, y, w, h, color, () => {
      items.forEach((text, j) => {
        const left = w > 300 ? x + 18 + j * 171 : x + 27;
        note(text, left, y + (h > 300 ? 65 + j * 138 : 52), paper, 153, h > 300 ? 116 : 94, 13);
      });
    });
  });
}

export function quadrant(s: Surface) {
  const { label, group, note, box } = s;
  label("Make the cut", 36, 20, 760, 36, ink, true);
  label("MOVE IDEAS BY   /   IMPACT + EFFORT", 751, 48, 384, 12, "#633aa6", true);
  const quadrants = [
    ["Do now", "#ffbf66", "Shorter form", "Quick search", "Save filters"],
    ["Plan", "#d79eff", "Team billing", "Offline access", "Shared boards"],
    ["Fill a gap", "#b5a0ff", "New icons", "Help links", "Share preview"],
    ["Set aside", "#72dfcf", "Theme builder", "New editor", "Video chat"],
  ];
  quadrants.forEach(([name, color, ...cards], i) => {
    const x = 141 + i % 2 * 481, y = 119 + Math.floor(i / 2) * 238;
    group(name, x, y, 464, 222, color, () => {
      cards.forEach((text, j) => note(text, x + 23 + j * 143, y + 60 + (j % 2 ? 24 : 0), paper, 128, 110));
    });
  });
  box(27, 205, 101, 55, ink, "High", 15, paper);
  box(27, 441, 101, 55, ink, "Low", 15, paper);
  label("IMPACT", 33, 330, 100, 13, ink, true);
  label("Lower effort", 136, 609, 345, 16, ink, true);
  label("Higher effort", 962, 609, 177, 16, ink, true);
}

export function outcomes(s: Surface) {
  const { label, box, note, connect } = s;
  const red = "#bd432e";
  label("We made 10,000 umbrellas.", 34, 20, 1110, 38, ink, true, "Georgia");
  label("Is anyone dry?", 34, 92, 800, 38, red, true, "Georgia");
  const steps = [
    ["Output", "10,000 units", "Count what we make", "Production ledger"],
    ["Reach", "6,200 people", "Check who got one", "Pickup receipts"],
    ["Outcome", "4,100 users", "Observe real use", "Rainy day survey"],
    ["Impact", "Fewer wet trips?", "Test the difference", "Compare routes"],
  ];
  let last = "";
  steps.forEach(([title, metric, hint, proof], i) => {
    const x = 36 + 281 * i;
    label(title.toUpperCase(), x, 228, 230, 12, ink, true);
    const current = box(x, 270, 235, 94, [ink, "#177473", "#d59a2a", red][i], metric, 16, i === 2 ? ink : paper, "roundRect");
    if (last) connect(last, current);
    last = current;
    label(hint, x, 382, 236, 14, ink, true);
    note(proof, x, 441, paper, 225, 104);
  });
  label("ASK NEXT    /    How many trips would have stayed dry without us?", 34, 600, 1070, 18, red, true);
}

export function usecases(s: Surface) {
  const { label, box, note } = s;
  label("Choose a pilot", 35, 15, 670, 36, ink, true);
  label("Rate the evidence before committing a team.", 661, 53, 469, 14, ink);
  const names = ["Opportunity", "Time saved", "Evidence", "Risk", "Next step"];
  const cases = [
    ["Route tickets", "12 hours per week", "1,200 labels", "Wrong queue", "Pilot with ops"],
    ["Suggest replies", "6 hours per week", "400 examples", "Wrong tone", "Test in draft"],
    ["Flag duplicates", "3 hours per week", "No baseline", "Missed orders", "Gather a sample"],
  ];
  names.forEach((name, col) => {
    const x = 36 + 219 * col;
    box(x, 130, 203, 66, ink, name, 15, paper);
    cases.forEach((row, i) => {
      const y = 217 + i * 124;
      if (col === 0) box(x, y, 203, 106, notes[5], row[col], 15);
      else note(row[col], x + 5, y, col === 4 ? notes[[1, 0, 2][i]] : paper, 193, 106, 14);
    });
  });
  label("DECISION   /   Test routing on one queue. Review errors together after 100 tickets.", 34, 607, 1110, 16, ink, true);
}

export function delivery(s: Surface) {
  const { label, box, rule } = s;
  const green = "#195d44";
  label("From brief to opening", 32, 16, 825, 33, green, true);
  box(902, 32, 217, 51, green, "8 WEEK PLAN", 13, paper);
  box(38, 117, 1080, 446, paper);
  for (let i = 0; i < 8; i++) {
    const x = 286 + 104 * i;
    box(x, 117, 101, 50, i % 2 ? "#c9e8d4" : "#b3deca", "W" + (i + 1), 14);
    rule(x, 169, x, 561, "#d9e7df", 1);
  }
  const tasks = [
    ["Brief", "Jo", 0, 2, "Agree scope"], ["Concept", "Mel", 1, 2, "Sketch layout"],
    ["Loans", "Ada", 1, 4, "Confirm agreements"], ["Fabrication", "Ted", 3, 3, "Build displays"],
    ["Promotion", "Ari", 4, 3, "Release campaign"], ["Installation", "Mel", 5, 2, "Hang art"],
    ["Opening", "Jo", 7, 1, "Launch"],
  ] as const;
  tasks.forEach(([task, person, start, length, title], i) => {
    const y = 178 + i * 55;
    label(task, 49, y, 155, 14, green, true);
    label(person, 217, y, 65, 13);
    box(289 + 104 * start, y, 104 * length - 7, 39, notes[i % 6], title, 12, ink, "roundRect");
  });
  label("GATE 01   /   Sign loans before shipping.", 35, 597, 529, 15, green, true);
  label("GATE 02   /   Check lighting before launch.", 597, 597, 531, 15, green, true);
}
