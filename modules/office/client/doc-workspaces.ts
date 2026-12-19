import type { DocLayout } from "./doc-layout";

export async function clientroom({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const ink = "#292438", sand = "#fbecda", blue = "#e4effb";
  await image("swatch", "Vivid paper samples in the print studio", 128);
  label("PAPER ROAD    /    DESIGN STUDIO                           CLIENT FILE    04", { color: ink, rule: ink });
  title("North Pier Coffee", { size: 36, face: serif, color: ink });
  paragraph("Brand identity   /   Lin & Remy   /   First review on April 17", { italic: true, size: 15 });
  table([
    ["01    The brief", "02    Your next review"],
    ["Design a cup and a small sign for the ferry kiosk. The logo must be legible from across the pier.", "Compare two lettering samples in the window at noon. Send a single choice to Remy by Friday."],
  ], { widths: [1, 1], header: blue, headerInk: ink, rowColors: [blue, sand], size: 13 });
  heading("Approval log", { color: ink });
  table([
    ["Work", "Stage", "Reviewer", "Due"],
    ["Wordmark", "Choose one of two options", "Lin", "Apr 17"],
    ["Cup wrap", "Awaiting printer proof", "Mo", "Apr 23"],
    ["Shop sign", "Measure mounting area", "Remy", "Apr 28"],
  ], { widths: [21, 43, 18, 18], header: ink, stripe: blue, size: 12 });
  heading("Delivery checklist", { color: ink });
  paragraph("Share the colour tests on coated and uncoated stock.", { checked: true });
  paragraph("Save the approved master artwork with the printer’s bleed settings.", { checked: false });
  paragraph("Hand over the font licences and confirm the first print quantity.", { checked: false });
  label("CONTACT   /   remy@paperroad.example                     FILES   /   North Pier › Proofs", { rule: ink, before: 14 });
}

export async function oneonone({ label, title, heading, paragraph, table, banner, serif }: DocLayout) {
  const ink = "#222222", smoke = "#f1f0ed", poppy = "#a52c25";
  banner("ridge", "Vermilion sun over a mountain ridge", 153);
  title("A conversation about growth", { color: ink, size: 32 });
  label("DREW   +   MAX                   14 MAY    /    30 MINUTES", { color: poppy, rule: ink });
  table([
    ["Before we talk", "Questions for today"],
    ["Drew brings a recent piece of work. Max brings one example of feedback from a partner team.", "Which part of the last review felt easy? Where did we lose time? What would you like to lead on your own?"],
  ], { widths: [42, 58], header: ink, rowColors: [ink, smoke], size: 13 });
  heading("01   What went well", { color: ink });
  paragraph("Drew ran the first half of the client workshop. A sketch of the sign-up process helped the group agree on where the handoff belongs.");
  heading("02   What to try next", { color: ink });
  paragraph("“I’d like to practise holding the room when we have two equally good options.”", { size: 17, face: serif, italic: true, color: poppy });
  paragraph("Drew will lead the next design review. Max will watch how the group reaches a decision and take notes.");
  heading("03   Before we meet again", { color: ink });
  paragraph("Drew   /   May 20   •   Circulate the agenda with one clear question.", { checked: false });
  paragraph("Max   /   May 21   •   Reserve ten minutes for feedback after the session.", { checked: false });
  label("NEXT CONVERSATION                   28 MAY    /    REVIEW THE NOTES TOGETHER", { rule: ink, before: 13 });
}

export async function bookshelf({ label, title, heading, paragraph, table, image, serif }: DocLayout) {
  const cocoa = "#503922", earth = "#8a5227", straw = "#f9f1dc";
  await image("reading", "Late afternoon in a neighbourhood library", 178);
  title("A shelf of my own", { face: serif, bold: false, size: 39, color: cocoa });
  label("AUTUMN    /    READING JOURNAL                          BOOK   08   OF   12", { color: earth, rule: earth });
  table([
    ["READING NOW", "UP NEXT", "FINISHED"],
    ["The Ferry House", "A Short Winter", "In the Orchard"],
    ["E. Rios   /   p. 128 of 204", "Jun Lin   /   Essays", "M. Roy   /   4 out of 5"],
  ], { widths: [1, 1, 1], header: straw, headerInk: earth, color: cocoa, stripe: straw, size: 12 });
  heading("The Ferry House", { face: serif, size: 24, color: cocoa });
  paragraph("“Every summer we moved the table closer to the water.”", { face: serif, size: 17, italic: true, inset: 18, spacing: 1.9, background: straw, color: cocoa });
  paragraph("Chapter 6    /    Page 97", { color: earth, bold: true, size: 11 });
  paragraph("I drew a map of the kitchen after this chapter. The family keeps talking about the tide, but the only thing that moves in the story is the furniture.", { face: serif, size: 15, spacing: 1.35 });
  heading("For book club", { face: serif, color: cocoa, size: 21 });
  paragraph("Where does the narrator first admit that the house is for sale?", { checked: false });
  paragraph("Bring the sketch and compare it with the floor plan on the last page.", { checked: false });
  label("NEXT MEETING    /    OCT 18    •    EAST BRANCH LIBRARY", { color: earth, before: 15, rule: earth });
}

export async function weekplan({ label, title, heading, paragraph, table, banner }: DocLayout) {
  const purple = "#533978", teal = "#08625e", mist = "#e7f5f2";
  banner("tide", "Bars fading from violet to teal", 100);
  title("This week at the studio", { size: 34, color: teal });
  label("SEPTEMBER 14–18                         PRIORITY    /    LAUNCH THE AUTUMN CATALOGUE", { color: purple, rule: purple });
  table([
    ["MON    14", "TUE    15", "WED    16", "THU    17", "FRI    18"],
    ["Edit", "Photograph", "Assemble", "Proof", "Publish"],
    ["Cut copy to fit", "Shoot covers", "Place captions", "Order a test", "Release at 11"],
    ["Confirm prices", "Label files", "Send layout", "Review colour", "Notify partners"],
  ], { widths: [1, 1, 1, 1, 1], header: teal, rowColors: [teal, mist, "#f6f0fc", mist], size: 12 });
  heading("The three things that matter", { color: purple });
  paragraph("Collect permission to print each of the eight photographs.", { checked: true });
  paragraph("Get a sign-off on paper colour from the print shop by Thursday.", { checked: false });
  paragraph("Have the shop team test the published link on a phone.", { checked: false });
  heading("Time reserved", { color: teal });
  table([
    ["Focus block", "When", "Working with"],
    ["Photo studio", "Tue   /   09:00–12:00", "Imani"],
    ["Proof pickup", "Thu   /   15:00–15:30", "West Print"],
    ["Release check", "Fri   /   10:30–11:00", "Kit"],
  ], { widths: [32, 35, 33], header: purple, stripe: "#f6f0fc", size: 12 });
  heading("Friday review", { color: purple });
  paragraph("What slipped, who needs to know, and what deserves a place on Monday’s list?", { italic: true, color: teal, background: mist, inset: 12, spacing: 1.8 });
}
