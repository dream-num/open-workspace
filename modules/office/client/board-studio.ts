import { ink, notes, paper, type Surface } from "./board-layout";

export function journey(s: Surface) {
  const { label, box, rule } = s;
  label("From guest to regular", 32, 12, 875, 36, paper, true);
  label("CUSTOMER JOURNEY", 895, 43, 251, 13, "#f1ff57", true);
  const stages = [
    ["Notice", "A friend shares", "a class link.", "Is it for me?"],
    ["Compare", "Browse teachers", "and price tiers.", "Which level?"],
    ["Book", "Choose a slot", "and pay.", "Can I cancel?"],
    ["Arrive", "Meet the host", "at the door.", "Am I on time?"],
    ["Join", "Try a new skill", "with a partner.", "Did I get it?"],
    ["Return", "Ask about the", "next session.", "Same teacher?"],
  ];
  const colors = ["#fa907e", "#38e293", "#48e8e1", "#bf9bff", "#ffbb54", "#f1ff57"];
  for (let i = 1; i < stages.length; i++) {
    const x = 36 + i * 184;
    rule(x - 108, i % 2 ? 320 : 424, x + 76, i % 2 ? 424 : 320, colors[i], 9);
  }
  stages.forEach(([name, line1, line2, ask], i) => {
    const x = 36 + i * 184, y = i % 2 ? 369 : 265;
    const color = colors[i];
    box(x + 20, y, 112, 112, color, "0" + (i + 1), 25, ink, "ellipse");
    const t = i % 2 ? 503 : 101;
    label(name, x, t, 169, 18, color, true);
    label(line1, x, t + 47, 172, 13, paper);
    label(line2, x, t + 73, 172, 13, paper);
    label(ask, x, t + 109, 176, 12, color, true);
  });
}

export async function moodboard(s: Surface) {
  const { label, box, photo } = s;
  label("Quiet interiors", 34, 24, 800, 40, "#254238", false, "Georgia");
  label("MATERIALS    /    STUDY    01", 848, 51, 290, 12, "#254238", true);
  await photo("sofa", 40, 120, 495, 384);
  await photo("lamp", 550, 120, 264, 180);
  await photo("villa", 550, 315, 264, 189);
  await photo("moss", 830, 120, 288, 384);
  ["#37463a", "#a9b799", "#dc983d", "#a44022", "#593525"].forEach((color, i) => {
    box(40 + i * 218, 529, 206, 56, color);
    label(["Forest", "Sage", "Ochre", "Clay", "Walnut"][i], 37 + i * 218, 590, 200, 16, ink, true);
    label(color.toUpperCase(), 37 + i * 218, 627, 200, 12);
  });
}

export function wireframes(s: Surface) {
  const { box, label, group } = s;
  const blue = "#2452df";
  label("Book a class", 36, 14, 585, 35, ink, true);
  label("MOBILE FLOW    /    TAP THROUGH THE FIVE STEPS", 637, 54, 510, 12, ink, true);
  const flow = [
    ["Discover", "Find a class", "Ceramics", "Painting", "See pottery"],
    ["Details", "Clay basics", "Saturday", "45 min   /   $30", "Check dates"],
    ["Reserve", "Pick a time", "10.00 AM", "02.00 PM", "Save my spot"],
    ["Review", "One seat", "Studio 3", "Total   $30", "Confirm"],
    ["Success", "You’re in!", "Sat   /   10 AM", "Studio 3", "Add to calendar"],
  ];
  flow.forEach(([step, title, a, b, action], i) => {
    const x = 37 + i * 219;
    group("0" + (i + 1) + "   " + step, x, 139, 204, 428, paper, () => {
      box(x + 16, 200, 172, 42, paper, title, 16);
      if (i < 2) {
        box(x + 17, 255, 170, 91, "#e7ecf7");
        box(x + 56, 283, 51, 40, "#98b3e0", "", 12, ink, "triangle");
        box(x + 85, 272, 69, 51, "#6b8abe", "", 12, ink, "triangle");
        box(x + 57, 270, 16, 16, "#e7ab41", "", 12, ink, "ellipse");
      } else {
        box(x + 64, 263, 76, 76, i === 4 ? notes[1] : notes[5], ["", "", "10", "1", "OK"][i], 18, ink, "ellipse");
      }
      box(x + 17, 362, 170, 44, i === 2 ? "#d1e3ff" : "#f1f3f8", a, 13);
      box(x + 17, 412, 170, 44, "#f1f3f8", b, 13);
      box(x + 17, 491, 170, 51, blue, action, 12, paper, "roundRect");
    });
  });
  label("TEST    /    Can a new student book Saturday morning without asking for help?", 34, 606, 1105, 15, ink, true);
}

export async function monsters(s: Surface) {
  const { label, box, photo } = s;
  const violet = "#5b3294";
  label("Monster workshop", 33, 17, 742, 35, violet, true);
  label("ICEBREAKER    /    6 MIN", 902, 53, 242, 12, violet, true);
  box(39, 120, 381, 508, paper, "", 16, ink, "roundRect");
  label("01    Pick your parts", 68, 145, 327, 18, violet, true);
  const shapes = ["ellipse", "triangle", "star5", "heart", "hexagon", "cloud", "diamond", "moon", "roundRect"];
  shapes.forEach((type, i) => {
    box(75 + i % 3 * 107, 211 + Math.floor(i / 3) * 102, 74, 76, ["#ff6756", "#ffbd23", "#87c8ee", "#b583de"][i % 4], "", 14, ink, type);
  });
  for (let i = 0; i < 6; i++) box(82 + i * 52, 543, 31, 31, i % 2 ? violet : ink, "", 14, ink, "ellipse");
  box(440, 120, 332, 508, "#fff5d5", "", 16, ink, "roundRect");
  label("02    Build a face", 471, 145, 291, 18, violet, true);
  box(481, 247, 244, 258, "#53c7ad", "", 14, ink, "ellipse");
  [536, 610].forEach(x => {
    box(x, 310, 64, 67, paper, "", 12, ink, "ellipse");
    box(x + 19, 327, 30, 30, ink, "", 12, ink, "ellipse");
  });
  box(571, 410, 69, 32, violet, "", 12, ink, "ellipse");
  label("Drag shapes onto the face.", 470, 551, 298, 14);
  await photo("monster", 793, 121, 331, 333);
  label("03    Tell a story", 795, 480, 306, 19, violet, true);
  label("Give it a name, a talent", 795, 533, 311, 15);
  label("and a favorite snack.", 795, 568, 311, 15);
}

export function chapters(s: Surface) {
  const { box, label, note } = s;
  label("Story beats", 32, 14, 725, 40, ink, true, "Georgia");
  label("SHORT FICTION    /    REORDER THE SCENES", 662, 51, 482, 12, ink, true);
  const beats = [
    ["The hook", "A voice in the attic", "Who lives there?"],
    ["The call", "A missing key", "Enter or wait?"],
    ["First turn", "The door opens", "A familiar tune"],
    ["The climb", "A wall of records", "One still spins"],
    ["Midpoint", "Her own voice", "A date in the future"],
    ["The cost", "The floor gives way", "No way out"],
    ["A choice", "Save one record", "Or save the player"],
    ["Climax", "She sings along", "The room shifts"],
    ["Return", "Sunlight returns", "The attic is empty"],
    ["Last image", "A child humming", "The same tune"],
  ];
  beats.forEach(([title, scene, cue], i) => {
    const x = 37 + i % 5 * 219, y = i < 5 ? 122 : 388;
    const fill = ["#f6acc3", "#fcd968", "#94dbd5", "#c4b6eb", "#afdb86"][i % 5];
    box(x, y, 206, 227, fill);
    label((i + 1) + "   " + title, x + 10, y + 9, 190, 15, ink, true);
    note(scene, x + 14, y + 53, paper, 178, 77);
    note(cue, x + 14, y + 140, paper, 178, 70, 12);
  });
}
