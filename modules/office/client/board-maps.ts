import { ink, notes, paper, type Surface } from "./board-layout";

export function radial(s: Surface) {
  const { label, box, connect, note } = s;
  label("01   /   GO TO MARKET", 36, 18, 420, 12, "#bb4415", true);
  label("Launch map", 34, 51, 650, 38, ink, true);
  label("Choose a branch. Add one decision to each note.", 677, 63, 452, 14);
  const root = box(477, 276, 206, 190, "#15466b", "TRAVEL APP", 18, paper, "ellipse");
  const items = [
    ["Audience", "Weekend hikers", "New residents"],
    ["Promise", "Plan in minutes", "Compare routes"],
    ["Channels", "Outdoor clubs", "City newsletters"],
    ["Milestones", "Beta in May", "Launch in June"],
  ];
  items.forEach(([name, first, last], i) => {
    const left = i % 2 === 0, y = i < 2 ? 164 : 450;
    const node = box(left ? 251 : 744, y + 36, 165, 78, "#94def1", name, 16, ink, "roundRect");
    const a = left ? "left" : "right", b = left ? "right" : "left";
    connect(root, node, "#216a94", a, b, false, 4);
    [first, last].forEach((text, j) => {
      const leaf = note(text, left ? 34 : 976, y - 29 + j * 111, notes[i], 150, 90, 13);
      connect(node, leaf, "#ed7937", a, b, false);
    });
  });
}

export function relay(s: Surface) {
  const { box, label, connect } = s;
  label("One return, three teams", 33, 23, 825, 36, ink, true);
  label("FOLLOW THE HANDOFFS", 886, 56, 250, 12, "#5645c7", true);
  ["Customer", "Support", "Finance"].forEach((name, i) => {
    box(36, 130 + 156 * i, 1088, 148, i % 2 ? "#e0def8" : "#ecebfb");
    box(36, 130 + 156 * i, 162, 148, ["#5645c7", "#6951db", "#796de7"][i], name, 16, paper);
  });
  const nodes = [
    ["Request return", 227, 0], ["Share receipt", 447, 0], ["Check order", 447, 1],
    ["Confirm items", 668, 1], ["Issue credit", 668, 2], ["Send notice", 894, 2], ["Close ticket", 894, 1],
  ] as const;
  let previous = "";
  nodes.forEach(([name, x, row], i) => {
    const node = box(x, 168 + 156 * row, 166, 72, i === 6 ? "#8ce4b3" : paper, name, 13, ink, "roundRect");
    if (i) {
      const down = i === 2 || i === 4;
      connect(previous, node, ink, down ? "bottom" : i === 6 ? "top" : "right", down ? "top" : i === 6 ? "bottom" : "left");
    }
    previous = node;
  });
  label("WORKSHOP    /    Add a note to each delay. Who owns the next step?", 33, 612, 1060, 14, ink, true);
}

export function fishbone(s: Surface) {
  const { label, box, rule, note } = s;
  label("Why are orders late?", 32, 15, 815, 34, ink, true);
  label("CAUSE ANALYSIS   /   25 MIN", 814, 48, 315, 12, ink, true);
  rule(55, 371, 998, 371, ink, 7);
  rule(50, 315, 124, 371, ink, 7);
  rule(50, 427, 124, 371, ink, 7);
  box(942, 286, 185, 168, ink, "Late orders", 17, paper, "ellipse");
  const sets = [
    ["People", "Weekend gaps", "New starters"], ["Process", "Batch release", "Extra review"],
    ["Systems", "Slow scanner", "Lost updates"], ["Supplies", "Box shortage", "Missing labels"],
    ["Metrics", "Wrong cutoff", "Stale counts"], ["Site", "One loading dock", "Narrow aisles"],
  ];
  sets.forEach(([name, a, b], i) => {
    const x = 139 + i % 3 * 273, top = i < 3;
    const color = ["#1f787c", "#b34332", "#5641a4"][i % 3];
    rule(x + 70, top ? 147 : 594, x + 218, 371, color, 4);
    box(x - 34, top ? 101 : 593, 190, 48, color, name, 15, paper, "roundRect");
    note(a, x - 36, top ? 173 : 508, paper, 162, 63, 13);
    note(b, x + 15, top ? 255 : 423, paper, 162, 63, 13);
  });
}

export function branching(s: Surface) {
  const { box, label, connect } = s;
  label("Which queue?", 32, 19, 790, 36, ink, true);
  label("SUPPORT   /   ROUTING TREE", 835, 52, 299, 13, "#513cb0", true);
  const start = box(35, 207, 175, 84, "#a3e7c1", "New request", 15, ink, "roundRect");
  const urgent = box(282, 149, 224, 201, notes[0], "Urgent?", 14, ink, "diamond");
  const incident = box(282, 433, 224, 106, "#ffb2a3", "Page on-call", 16, ink, "roundRect");
  const refund = box(600, 149, 224, 201, notes[0], "Refund?", 14, ink, "diamond");
  const pay = box(600, 433, 224, 106, "#b7d2fb", "Send to billing", 16, ink, "roundRect");
  const normal = box(919, 207, 202, 84, "#c6bcff", "Standard queue", 15, ink, "roundRect");
  connect(start, urgent);
  connect(urgent, refund);
  connect(refund, normal);
  connect(urgent, incident, ink, "bottom", "top");
  connect(refund, pay, ink, "bottom", "top");
  [390, 708].forEach(x => {
    label("YES", x + 14, 372, 70, 11, ink, true);
    label("NO", x + 140, 213, 69, 11, ink, true);
  });
  label("URGENT    /    Access blocked for a whole team or a live outage.", 33, 603, 1060, 16, ink, true);
}

export function branches(s: Surface) {
  const { label, box, connect } = s;
  label("How we work together", 32, 20, 941, 32, ink, true);
  const root = box(46, 251, 198, 198, "#ffb259", "One team", 19, ink, "ellipse");
  const groups = [
    ["Meetings", "Set a decision", "Share a recap"],
    ["Focus", "Protect mornings", "Use quiet hours"],
    ["Feedback", "Ask in context", "Offer a revision"],
    ["Growth", "Pair every Friday", "Rotate the lead"],
  ];
  groups.forEach(([name, first, second], i) => {
    const color = ["#b64c23", "#28599d", "#187346", "#904675"][i];
    const y = 106 + i * 136;
    const branch = box(439, y + 29, 237, 63, color, name, 16, paper, "roundRect");
    connect(root, branch, color, "right", "left", false, 3);
    [first, second].forEach((text, j) => {
      const practice = box(829, y + j * 63, 290, 54, paper, text, 14, color, "roundRect");
      connect(branch, practice, color, "right", "left", false, 2);
    });
  });
}
