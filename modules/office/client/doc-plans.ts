import type { DocLayout } from "./doc-layout";

export async function responsibility({ label, title, heading, paragraph, table, banner }: DocLayout) {
  const sky = "#e1f3fc", indigo = "#27367a", dusk = "#fcebdc";
  banner("prism", "Interlocking violet and cyan bands", 110);
  title("Who does what?", { size: 40, color: indigo });
  label("TECHNOLOGY    /    SERVICE DESK MIGRATION                             RELEASE   2.1", { color: indigo, rule: indigo });
  table([
    ["R    Responsible", "A    Accountable", "C    Consulted", "I    Informed"],
    ["Does the work", "Makes the decision", "Advises before action", "Gets the update"],
  ], { widths: [1, 1, 1, 1], header: sky, headerInk: indigo, rowColors: [sky, dusk], size: 12 });
  heading("Release responsibilities", { color: indigo });
  table([
    ["Activity", "Lead", "Engineer", "Support", "QA", "Data owner"],
    ["Agree the transfer list", "A", "C", "R", "I", "C"],
    ["Validate account fields", "I", "R", "C", "C", "A"],
    ["Test the import", "I", "R", "C", "A", "C"],
    ["Notify customers", "A", "I", "R", "I", "C"],
    ["Approve cutover", "A", "C", "C", "R", "C"],
    ["Check the first tickets", "I", "C", "A", "R", "I"],
  ], { widths: [32, 10, 15, 14, 10, 19], header: indigo, stripe: sky, emphasizeFirst: true, size: 12 });
  paragraph("Example     The engineer runs the test import. QA signs off after checking a sample of 50 tickets.", { inset: 12, spacing: 1.55, background: dusk, before: 8 });
  heading("Before sign-off", { color: indigo });
  paragraph("Give each activity exactly one accountable person and at least one person doing the work.", { checked: true });
  paragraph("Confirm cover for the data owner during release week.", { checked: false });
  label("PROJECT LEAD   /   TESS                            REVIEW WITH ALL FIVE ROLES   /   JUL 6", { color: indigo, rule: indigo, before: 10 });
}

export async function validate({ label, title, heading, paragraph, table, serif }: DocLayout) {
  const ink = "#182943", lemon = "#ffed98", ice = "#eaf2fb";
  label("01   /   LAB NOTES                          SERVICE DESIGN     •     SPRINT 07", { color: ink, rule: ink });
  title("What if we tried…", { size: 42, face: serif, color: ink });
  paragraph("“A repair shop that comes to your office for an afternoon.”", { size: 17, spacing: 2, background: lemon, color: ink, inset: 16, bold: true });
  heading("Ideas to test", { color: ink });
  table([
    ["Idea", "Assumption", "Evidence", "Owner", "Next step"],
    ["Office repair day", "Staff will book ahead", "9 requests", "Ada", "Pilot"],
    ["Weekend drop box", "People can spare a key", "2 interviews", "Ren", "Ask again"],
    ["Tool lending", "Tools come back on time", "No trials yet", "Kim", "Hold"],
    ["Photo quotes", "A photo saves a visit", "6 of 8 cases", "Sol", "Repeat"],
  ], { widths: [22, 34, 18, 11, 15], header: ink, stripe: ice, size: 12, emphasizeFirst: true });
  heading("The smallest useful test", { color: ink });
  table([
    ["01    Offer", "02    Measure", "03    Decide"],
    ["Offer twelve slots at one office on Friday.", "Count confirmed bookings by Wednesday at noon.", "Run the pilot if at least eight slots are filled."],
  ], { widths: [1, 1, 1], header: ice, headerInk: ink, rowColors: [ice, "#fff8d6"], size: 12 });
  heading("After the trial", { color: ink });
  paragraph("Record cancellations separately from completed repairs.", { checked: false });
  paragraph("Ask two people who passed on the offer what held them back.", { checked: false });
  paragraph("Decision log    /    Enter the result, the date and what you will try next.", { background: ice, color: ink, bold: true, spacing: 1.85, before: 11, inset: 12 });
}

export async function balance({ label, title, heading, paragraph, table, photo, serif }: DocLayout) {
  const olive = "#344f30", tea = "#e7efdf", cream = "#fcf7e7";
  const park = await photo("garden", "Daisies in the sun", 143, 250);
  const cup = await photo("matcha", "Morning tea", 143, 250);
  const sun = await photo("river", "Woodland and running water", 143, 250);
  table([
    [park, cup, sun],
  ], { widths: [1, 1, 1] });
  title("A season in balance", { color: olive, size: 38, face: serif });
  paragraph("Look back at an ordinary week. Where did your time go, and which part of the week would you gladly repeat?", { color: olive, inset: 12, spacing: 1.6, background: tea });
  heading("How the week felt", { color: olive });
  table([
    ["Area", "Satisfaction   /   10", "What I noticed", "A small change"],
    ["Rest", "6", "Evenings ran late", "Read after dinner"],
    ["Friendship", "8", "Walks made it easy to talk", "Keep Saturday free"],
    ["Learning", "5", "I missed both classes", "Book a lunch session"],
    ["Home", "7", "Cooking together helped", "Plan two shared meals"],
    ["Creativity", "4", "No sketching this week", "Carry a pocket pad"],
  ], { widths: [16, 22, 32, 30], header: olive, stripe: tea, size: 12 });
  heading("One promise for the next seven days", { color: olive });
  paragraph("I’ll take my sketchbook on the walk to the station and draw for ten minutes while I wait.", { face: serif, italic: true, size: 15, color: olive, background: cream, spacing: 1.65, inset: 10 });
  paragraph("Put the small notebook and a pencil in my bag.", { checked: true });
  paragraph("On Sunday, choose a drawing and write down how the habit felt.", { checked: false });
  label("RETURN TO THIS PAGE    /    SUNDAY AFTER BREAKFAST", { color: olive, rule: olive, before: 12 });
}
