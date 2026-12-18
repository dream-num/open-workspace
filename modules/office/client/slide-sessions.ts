import { presentation } from "./slide-pages";

export async function incident() {
  const deck = presentation({
    name: "Relay    /    Service review", paper: "#fff9f5", ink: "#201f22", accent: "#d62517", tint: "#ffe0da", face: "Arial",
  });
  const cover = deck.start("Incident review", "#d52216", "Review an interruption to order confirmation emails with the support and engineering teams.");
  await cover.photo("desk", 416, 0, 544, 540);
  cover.shape(415, 0, 126, 107, "#d52216");
  cover.shape(415, 429, 202, 111, "#d52216");
  cover.shape(812, 339, 148, 201, "#d52216");
  const white = { color: "#ffffff", bold: true };
  cover.text("RELAY    /    MAY 07", 29, 37, 363, 12, white);
  cover.text("Incident", 25, 238, 386, 51, white);
  cover.text("review", 25, 311, 386, 51, white);
  cover.text("Order confirmations", 30, 446, 371, 19, white);

  await deck.metrics("Orders arrived before the emails", "desk", ["37 min", "614", "0"], ["Delay window", "Messages delayed", "Orders lost"], "Confirm all orders were retained. Only the confirmation step was delayed.");
  deck.list("How the delay unfolded", ["Local time", "What changed", "Lead"], [
    ["09:08", "Queue stopped draining", "Operations"],
    ["09:14", "First customer report", "Support"],
    ["09:26", "Worker pool restored", "Platform"],
    ["09:45", "Last delayed message sent", "Operations"],
  ], "Compare the customer report with the first alarm. Explain the gap.");
  deck.grid("Why detection took six minutes", [
    ["Trigger", "The new worker pool opened", "with too few available slots."],
    ["Blind spot", "The alarm counted errors.", "The backlog grew silently."],
    ["Recovery", "Restore the previous pool.", "Drain pending messages in order."],
    ["Prevention", "Alert on the oldest message.", "Test at peak order volume."],
  ], "Invite the on-call team to verify the sequence against their notes.");
  deck.close(["Show customers", "the delivery status."], "Publish the delay notice and run the queue drill by May 21.", "Service owner    /    Mo Park     •     Next review May 24", "Record the drill result and the time to the first alert.");
  return deck.pages;
}

export async function offsite() {
  const deck = presentation({
    name: "Field Office    /    Planning day", paper: "#20232a", ink: "#f9f8ed", accent: "#93de77", tint: "#303c59", face: "Arial",
  });
  const cover = deck.start("Strategy session", "#1e2229", "Set a single outcome for the planning day.");
  await cover.photo("council", 402, 0, 558, 540);
  cover.shape(0, 369, 602, 171, "#1e2229");
  cover.dot(41, 35, 99, "#fffdf2");
  cover.dot(151, 35, 99, "#4a86f4");
  cover.dot(41, 145, 99, "#ade982");
  const chalk = { color: "#f9f8ed", bold: true };
  cover.text("FIELD OFFICE    /    PLANNING DAY", 40, 298, 358, 12, chalk);
  cover.text("Strategy", 36, 359, 542, 47, chalk);
  cover.text("offsite", 36, 424, 542, 47, chalk);
  cover.shape(886, 465, 74, 75, "#367dff");

  await deck.feature(["One bet for", "the next quarter"], "council", "Opening question", ["Which one change would save", "a customer an hour each week?", "Write it down before we talk."], "Ask everyone to write independently. Leave two minutes of silence.");
  deck.list("The morning plan", ["Start", "Session", "Facilitator"], [
    ["09:00", "Listen to three customer calls", "Jules"],
    ["09:40", "Sketch possible changes", "Noor"],
    ["10:25", "Pair up and challenge the ideas", "Pat"],
    ["11:15", "Pick one trial and name a lead", "Jules"],
  ], "Take a ten-minute break before the vote. Move any unresolved decisions to the closing list.");
  deck.grid("How to make the choice", [
    ["Customer value", "Which step disappears?", "How often does it happen?"],
    ["Cost", "What can we build in a week?", "Who has time for the trial?"],
    ["Evidence", "Which call supports the idea?", "What do we still need to learn?"],
    ["Risk", "Who could lose access?", "Can we undo the change?"],
  ], "Give each pair a different question. Ask them to challenge the leading idea.");
  deck.close(["Write the first", "experiment."], "Each group has ten minutes to name a test, an owner and a date.", "Report back    /    11:45    /    Studio A", "Photograph the agreed plan and circulate it before the team leaves.");
  return deck.pages;
}

export async function watergarden() {
  const deck = presentation({
    name: "Ana Vale    /    Selected work", paper: "#f6f4f1", ink: "#23302d", accent: "#d54133", tint: "#dfe8da", face: "Georgia",
  });
  const cover = deck.start("Art portfolio", "#f6f4f1", "Introduce a series of paintings about changing light on garden ponds.");
  await cover.photo("lilies", 438, 61, 443, 422);
  cover.dot(392, 21, 85, "#d24134");
  cover.dot(348, 421, 54, "#efbe3f");
  cover.dot(894, 144, 52, "#4b6438");
  cover.shape(28, 37, 4, 435, "#cf4b3b");
  cover.text("Water", 61, 104, 373, 49, { face: "Georgia" });
  cover.text("gardens", 61, 174, 369, 49, { face: "Georgia", italic: true });
  cover.text("Ana Vale", 64, 364, 320, 19, { bold: true });
  cover.text("Selected work    /    2024–26", 64, 408, 352, 14);

  await deck.strip("Where the colours came from", [
    ["river", "Shadow", "Study photograph 01"],
    ["garden", "Sun", "Study photograph 02"],
    ["sea", "Distance", "Study photograph 03"],
  ], "Explain how three outdoor studies guided the first mix of colours.");
  await deck.feature(["Noon at the", "lower pond"], "lilies", "01   /   Oil on linen", ["80 × 100 cm    /    2025", "I left the water dark until", "the last layer of yellow."], "Point to the small breaks in the brushwork where the canvas still shows.", true);
  await deck.strip("A closer look", [
    ["lilies", "The shape of a petal", "A short stroke of warm white"],
    ["swatch", "A studio palette", "Ultramarine, ochre and red"],
  ], "Compare the studio colours with the ones that made it onto the canvas.");
  await deck.feature(["Open studio", "in September"], "atelier", "Visit   /   Room 3", ["Saturdays, 11 am to 4 pm", "East Garden Studios", "ana@watergarden.example"], "Share the printed catalogue and offer a studio visit by appointment.");
  return deck.pages;
}

export async function prototype() {
  const deck = presentation({
    name: "Facet   /   Prototype 04", paper: "#0b0b0e", ink: "#eaeafe", accent: "#b08aff", tint: "#262337", face: "Arial",
  });
  const cover = deck.start("Prototype demo", "#000000", "Present a pocket light that shows whether a meeting room is free.");
  await cover.photo("prism", 485, 0, 475, 540);
  const white = { color: "#faf8ff", bold: true };
  cover.text("FACET    /    04", 43, 54, 380, 14, { color: "#b79cff", bold: true });
  cover.text("Prototype", 38, 184, 475, 49, white);
  cover.text("demo", 38, 254, 475, 49, white);
  cover.text("Room status at a glance", 43, 393, 407, 18, { color: "#e3dffc" });

  await deck.feature(["Is the room", "actually free?"], "desk", "01   /   User need", ["A calendar says “booked”.", "A visitor sees an empty room.", "Which signal should they trust?"], "Walk through the difference between a booking and a confirmed check-in.");
  await deck.strip("Three steps at the door", [
    ["atrium", "01   Approach", "Look for the light."],
    ["prism", "02   Check", "Read the occupied symbol."],
    ["council", "03   Enter", "Confirm on arrival."],
  ], "Show the symbol and light together. Ask whether the status can be read without colour.");
  deck.bars("Visitors recognised a free room", "People who completed each step unaided   /   12 participants", [
    ["Find the light", 12, "12 of 12"],
    ["Read the status", 10, "10 of 12"],
    ["Check in", 7, "7 of 12"],
  ], "Five visitors looked for the check-in button on the door.", "Explain how we recorded unaided completion. Avoid generalising beyond the test group.");
  await deck.feature(["Move the control", "to eye level"], "prism", "04   /   Next prototype", ["Test a larger tactile button.", "Keep a symbol beside the light.", "Repeat the trial with new visitors."], "Approve a single revised housing before changing the electronics.", true);
  return deck.pages;
}
