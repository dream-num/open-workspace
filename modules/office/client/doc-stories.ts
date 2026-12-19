import type { DocLayout } from "./doc-layout";

export async function storyboard({ label, title, heading, paragraph, table, photo }: DocLayout) {
  const rose = "#842f4e", petal = "#ffe9ed";
  paragraph("EXPERIENCE LAB    /    03    •    IN-STORE PICKUP", { background: petal, color: rose, bold: true, spacing: 2.4, inset: 12 });
  title("The eight-minute connection", { size: 39, color: rose });
  paragraph("A passenger has eight minutes to make a connection. What would let them collect a drink without joining the order queue?", { size: 15, before: 2 });
  const counter = await photo("baristas", "Café team behind the counter", 166, 247);
  const brew = await photo("pour", "Coffee brewing", 166, 247);
  const cup = await photo("matcha", "A freshly prepared drink", 166, 247);
  table([
    ["01    Arrival", "02    Waiting", "03    Collection"],
    [counter, brew, cup],
    ["“Is this the right line?”", "“Did they get my order?”", "“Is this one mine?”"],
    ["The doorway hides the pickup sign.", "A grinder drowns out the order call.", "Two cups have a similar name."],
  ], { widths: [1, 1, 1], header: rose, stripe: petal, size: 12 });
  heading("The scene to change", { color: rose });
  paragraph("02   /   Place an order number on a small screen beside the grinder. Repeat the same number on the receipt and the cup.", { inset: 12, background: petal, spacing: 1.5 });
  heading("Next test", { color: rose });
  paragraph("Draw the three states of the screen and check the viewing distance.", { checked: true });
  paragraph("Ask five travellers to find their order without a verbal cue.", { checked: false });
  paragraph("Write down where each person stops to ask for help.", { checked: false });
  label("PASS CRITERION    /    FOUR OF FIVE COMPLETE PICKUP UNAIDED", { color: rose, rule: rose, before: 10 });
}

export async function focusday({ label, title, heading, paragraph, table, serif }: DocLayout) {
  const pine = "#114e41", mint = "#d9f3e5", leaf = "#eff9f3";
  label("TUESDAY    /    MAY 19                                ONE DAY AT A TIME", { color: pine, rule: pine });
  title("A little room to focus", { face: serif, size: 39, color: pine });
  paragraph("Today I want to leave the studio with one proof I can send to the printer.", { color: pine, background: mint, inset: 16, spacing: 2, size: 15, italic: true });
  const priorities = () => {
    heading("My top three", { color: pine, before: 3 });
    paragraph("Confirm the jacket size.", { checked: true });
    paragraph("Correct the back cover.", { checked: false });
    paragraph("Send the proof to Mira.", { checked: false });
    heading("If there’s time", { color: pine });
    paragraph("Collect paper samples.", { checked: false });
    paragraph("Label the archive boxes.", { checked: false });
  };
  const hours = () => {
    heading("My schedule", { before: 3, color: pine });
    for (const block of ["08:30    Walk and coffee", "09:00    Jacket artwork", "10:45    Proofread with Kit", "12:00    Lunch outdoors", "13:30    Quiet work", "15:00    Print review", "16:30    Send files and close"]) {
      paragraph(block, { after: 6, color: pine });
    }
  };
  table([
    [priorities, hours],
  ], { widths: [1, 1], rowColors: [leaf] });
  heading("Thoughts to come back to", { color: pine, rule: pine });
  paragraph("Try the pine green ink on off-white paper. Ask for a daylight photo before confirming the second run.", { before: 6 });
  heading("End of day", { color: pine });
  table([
    ["What moved forward?", "What can wait until tomorrow?"],
    ["The printer has the new spine measurements.", "Review the archive after the delivery arrives."],
  ], { widths: [1, 1], header: mint, headerInk: pine, rowColors: [mint, leaf], size: 12 });
}

export async function petcare({ label, title, heading, paragraph, table, image }: DocLayout) {
  const dark = "#35291c", sun = "#ffc749", cream = "#fff4d9";
  await image("ginger", "Ginger cat against a sunny yellow backdrop", 210);
  title("A weekend with Pip", { color: dark, size: 36 });
  label("HOME GUIDE    /    12–13 SEPTEMBER                            SITTER     /     SAM", { color: dark, rule: dark });
  paragraph("Pip waits near the door. Close the hall door before you open the front one.", { background: sun, color: dark, bold: true, inset: 12, spacing: 1.85 });
  heading("A familiar routine", { color: dark });
  table([
    ["Time", "What to do", "Where to look"],
    ["07:30", "Serve the labelled breakfast portion and refresh water.", "Fridge, top shelf"],
    ["13:00", "Play with the feather toy and put it away afterwards.", "Hall drawer"],
    ["18:00", "Set down dinner and scoop the litter tray.", "Kitchen and utility room"],
    ["21:30", "Check that Pip is indoors and close the windows.", "Look under the sofa"],
  ], { widths: [15, 55, 30], header: dark, stripe: cream, size: 12 });
  heading("Leave a note for Jo", { color: dark });
  paragraph("Saturday morning   /   Breakfast finished. Pip spent an hour on the windowsill.", { checked: true });
  paragraph("Saturday evening   /   Add a note about dinner and playtime.", { checked: false });
  paragraph("Sunday   /   Refill the water bowl and return the key.", { checked: false });
  heading("Contacts", { color: dark });
  paragraph("Jo   /   jo@example.com        •        Backup   /   Kim in flat 3B. The clinic card and carrier are by the coat rack.", { background: cream, inset: 11, spacing: 1.5 });
}

export async function folioindex({ label, title, heading, paragraph, table, photo, banner, serif }: DocLayout) {
  const rust = "#8f3926", sand = "#f8ede3", ink = "#252522";
  banner("linen", "Fine woven stripes", 68);
  const headshot = await photo("graduate", "Lin, product designer", 161, 161);
  const intro = () => {
    title("Lin Yu", { color: ink, size: 34, face: serif });
    label("OBJECTS    /    IMAGES    /    SHANGHAI", { color: rust });
    paragraph("I make objects for the kitchen and images that show how people use them. My work starts with a visit to a home or a workshop.", { size: 14 });
  };
  table([
    [headshot, intro],
  ], { widths: [24, 76] });
  heading("Two recent commissions", { color: rust, rule: rust });
  const craft = await photo("wheel", "Throwing a prototype water jug", 162, 368);
  const brand = await photo("soda", "A bottled citrus drink on a rose backdrop", 162, 368);
  table([
    ["01    Everyday jug", "02    Pulp & Peel"],
    [craft, brand],
    ["Industrial design   /   Kiln House", "Art direction   /   Orchard Drinks"],
    ["I shaped a lower handle for a steadier pour and tested three prototypes at the café.", "I used a pink sweep and hard sunlight to make a set of six shelf cards for the summer launch."],
  ], { widths: [1, 1], header: ink, stripe: sand, size: 12 });
  heading("Available for collaborations", { color: rust });
  paragraph("I take on one new project each month. Send a short description, proposed dates and budget to lin@studio.example.", { size: 13 });
  paragraph("Prepare a material sample pack for the next studio visit.", { checked: false });
}
