import { ink, notes, paper, type Surface } from "./board-layout";

export async function sailboat(s: Surface) {
  const { box, photo, label, note } = s;
  const navy = "#103565";
  label("Sailboat retro", 34, 16, 760, 42, navy, true);
  label("15 MIN    /    LOOK BACK TOGETHER", 793, 55, 330, 11, navy, true);
  await photo("sails", 371, 128, 418, 394);
  box(371, 522, 418, 120, navy);
  label("OUR DESTINATION", 391, 537, 360, 11, "#9de7d6", true);
  label("Invite the first 100 teams", 391, 568, 390, 20, paper, true);
  const topics = [
    ["Wind", "What moved us forward?", "Daily demos", "Quick reviews"],
    ["Sun", "Which moment felt best?", "First sign-up", "A thank you note"],
    ["Anchor", "What slowed the team down?", "Two trackers", "Late briefs"],
    ["Rocks", "What might catch us next?", "Holiday cover", "Slow imports"],
  ];
  topics.forEach(([name, prompt, a, b], i) => {
    const x = i % 2 ? 830 : 36, y = i < 2 ? 131 : 405;
    label(name, x, y, 280, 23, navy, true);
    label(prompt, x, y + 50, 292, 14, navy);
    note(a, x + 4, y + 99, notes[i], 129, 108);
    note(b, x + 150, y + 117, notes[i], 129, 108);
  });
}

export function blackbox(s: Surface) {
  const { box, label, rule, note } = s;
  const amber = "#ff9342";
  label("BLACK BOX", 30, 8, 695, 58, paper, true);
  label("09   /   CHECKOUT INTERRUPTION", 748, 37, 390, 13, amber, true);
  label("Trace the evidence. Name an owner for each fix.", 748, 74, 385, 12, paper);
  const times = [
    ["09.12", "Trigger", "Cache size cut", "Change log", "Test on peak data"],
    ["09.15", "Signal", "Error rate rises", "12% of orders", "Alert at 2%"],
    ["09.24", "Impact", "Order retries", "43 support chats", "Publish a notice"],
    ["09.31", "Response", "Undo rollout", "Ops on call", "Time a rollback"],
    ["09.48", "Recovery", "Cart restored", "Queue drained", "Check all refunds"],
  ];
  const points = [218, 187, 133, 162, 225];
  times.forEach(([time, title, fact, source, action], i) => {
    const x = 40 + i * 218;
    if (i) rule(x - 213, points[i - 1], x + 5, points[i], amber, 3);
    box(x, points[i] - 5, 10, 10, amber, "", 12, ink, "ellipse");
    label(time, x - 4, 240, 190, 12, amber, true);
    label(title, x - 5, 271, 200, 21, paper, true);
    note(fact, x, 339, "#f6f5f1", 195, 74);
    note(source, x, 424, "#e0dfda", 195, 74);
    note(action, x, 509, i === 3 ? amber : "#ffde91", 195, 88);
  });
  label("FOLLOW-UP     /     Mila to lead the next rollback drill on Friday.", 34, 621, 1060, 15, paper);
}

export async function climb(s: Surface) {
  const { box, photo, label, note } = s;
  const pine = "#074d3f";
  label("The climb", 30, 20, 480, 41, pine, true);
  label("Define the summit before you pick a route.", 34, 106, 470, 15, pine);
  await photo("ascent", 526, 36, 594, 399);
  const plan = [
    ["01", "Base camp", "Interview ten hikers", "JUL   /   Rae"],
    ["02", "First ridge", "Test the trail map", "AUG   /   Finn"],
    ["03", "Summit", "Open to 500 locals", "SEP   /   Sol"],
  ];
  plan.forEach(([n, title, aim, date], i) => {
    const y = 178 + i * 89;
    box(40, y, 57, 57, pine, n, 15, paper, "ellipse");
    label(title, 113, y - 3, 240, 17, pine, true);
    label(aim, 113, y + 32, 240, 13);
    label(date, 360, y + 10, 157, 12, pine, true);
  });
  ["What will help?", "What could stop us?", "How will we know?"].forEach((q, i) => {
    const x = 38 + i * 366;
    label(q, x - 4, 470, 340, 17, pine, true);
    note(["Trail partners", "Late permits", "20 repeat visits"][i], x, 523, notes[i], 157, 109);
    note(["Weekend trials", "Patchy signal", "5 partner walks"][i], x + 170, 523, notes[i], 157, 109);
  });
}

export function interviews(s: Surface) {
  const { box, label, note } = s;
  label("Why did they switch?", 34, 25, 750, 36, ink, true);
  label("JOB INTERVIEW     /     30 MIN", 837, 55, 330, 12, ink, true);
  box(38, 114, 1084, 64, ink, "When I travel for work, I want to share expenses before I forget the details.", 18, paper);
  const columns = [
    ["Before the switch", "What broke the routine?", "Lost receipts", "Busy month", "Manual totals", "Missed deadline"],
    ["In their words", "Capture the original phrasing.", "I was always late", "I had to guess", "I tried a scan", "It took a minute"],
    ["Decision criteria", "What changed the outcome?", "Low setup time", "Offline mode", "A shared log", "Manager trust"],
  ];
  columns.forEach(([name, question, ...cards], i) => {
    const x = 38 + i * 366;
    box(x, 194, 352, 373, paper);
    label(name, x + 16, 209, 320, 20, ink, true);
    label(question, x + 16, 252, 322, 13);
    cards.forEach((text, j) => note(text, x + 20 + j % 2 * 162, 301 + Math.floor(j / 2) * 122, notes[[5, 2, 1][i]], 149, 104));
  });
  box(38, 585, 1084, 64, "#b4ebde", "TEST NEXT     /     Observe how a pair of travelers split one receipt.", 16);
}

export async function festival(s: Surface) {
  const { box, label, note, photo } = s;
  const blue = "#193775";
  box(398, 31, 364, 602, blue);
  label("After the show", 420, 60, 328, 30, paper, true);
  label("OUTDOOR FESTIVAL   /   20 MIN", 425, 127, 312, 11, "#ffcf58", true);
  await photo("circus", 398, 182, 364, 268);
  label("Vote with a dot", 423, 478, 306, 20, paper, true);
  for (let i = 0; i < 8; i++) box(427 + i * 39, 547, 24, 24, i < 4 ? "#ffce3a" : "#f56ca0", "", 12, ink, "ellipse");
  const acts = [
    ["Encore", "Keep what worked.", "Sunset slot", "Local vendors"],
    ["Intermission", "What felt slow?", "Bag check", "Merch queue"],
    ["Cut", "Drop one unnecessary step.", "Paper tickets", "VIP wristbands"],
    ["Next season", "Run a small experiment.", "Silent stage", "Kids’ matinee"],
  ];
  acts.forEach(([title, hint, a, b], i) => {
    const x = i % 2 ? 800 : 36, y = i < 2 ? 31 : 342;
    box(x, y, 325, 58, ["#d62f67", "#f9bf2d", "#7149b1", "#ef6335"][i], title, 18, i === 1 ? ink : paper);
    label(hint, x, y + 76, 321, 14);
    note(a, x, y + 132, notes[i + 1], 151, 129);
    note(b, x + 171, y + 145, notes[i + 1], 151, 129);
  });
}
