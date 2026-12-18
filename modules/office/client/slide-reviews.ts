import { presentation } from "./slide-pages";

export async function ridgeview() {
  const deck = presentation({
    name: "North Range   /   September", paper: "#f5f2e9", ink: "#132634", accent: "#dd7043", tint: "#f3ddc7", face: "Arial Black",
  });
  const cover = deck.start("Monthly business review", "#152130", "Open with the September operating review for three trail centres.");
  await cover.photo("summit", 0, 0, 960, 540);
  const white = { color: "#ffffff" };
  cover.text("NORTH RANGE    /    SEPTEMBER", 45, 132, 760, 12, { ...white, bold: true });
  ["MONTHLY", "BUSINESS", "REVIEW"].forEach((line, i) => {
    cover.text(line, 41, 162 + i * 72, 760, 54, { ...white, face: "Arial Black", bold: true });
  });
  cover.text("Operations    /    Three trail centres", 45, 422, 670, 16, white);

  await deck.metrics("More visitors took a guided walk", "trail", ["24,810", "4,962", "20%"], ["Trail visits", "Guided walks booked", "Booking rate"], "Bookings are up two percentage points from August. Count each visit once.");
  deck.bars("The ridge trail led bookings", "Guided walks booked in September", [
    ["Ridge", 2382, "2,382"],
    ["River", 1588, "1,588"],
    ["Forest", 992, "992"],
  ], "The ridge trail accounted for 48% of guided walks.", "Explain how moving the first departure to 8 am helped accommodate school groups.");
  deck.list("Where we lost capacity", ["Centre", "Constraint", "Lost places"], [
    ["Ridge", "Guide shortage on Fridays", "72"],
    ["River", "Late shuttle connections", "48"],
    ["Forest", "Repairs to the footbridge", "32"],
  ], "Ask each coordinator to confirm the number of places the team can recover.");
  deck.close(["Add a Friday", "departure."], "Test one extra guide at the ridge for four weeks.", "Mina Cole    /    Review bookings on October 28", "Decide whether to keep the additional shift once the pilot ends.");
  return deck.pages;
}

export async function courtyard() {
  const deck = presentation({
    name: "Hearth    /    Property team", paper: "#f5f2e8", ink: "#293228", accent: "#aa643b", tint: "#e6e4d6", face: "Georgia",
  });
  const cover = deck.start("Property review", "#282e23", "Review the reuse of a former merchant house as small workspaces.");
  await cover.photo("atrium", 0, 0, 475, 540);
  const cream = { color: "#f9f3e6", face: "Georgia" };
  cover.text("HEARTH    /    PROPERTY TEAM", 516, 55, 401, 11, { color: cream.color, bold: true });
  cover.shape(520, 101, 382, 1, cream.color);
  cover.text("The Olive", 512, 175, 420, 54, cream);
  cover.text("Courtyard", 512, 253, 420, 54, cream);
  cover.text("A conversion study    /    June", 516, 407, 386, 16, { ...cream, italic: true });

  await deck.feature(["An old house,", "twelve studios"], "sofa", "01   /   The proposal", ["Keep the central courtyard.", "Open the street frontage.", "Fit out one model studio first."], "Explain why daylight and shared reception space affect the conversion plan.");
  deck.list("Comparable workspaces", ["Property", "Monthly rent per studio", "Occupied"], [
    ["Lime House", "$1,180", "11 of 12"],
    ["Market Court", "$1,260", "14 of 16"],
    ["Canal Rooms", "$1,220", "9 of 10"],
  ], "These illustrative comparisons use furnished rooms of a similar size.");
  deck.bars("Which rooms drew interest?", "First choice among 40 prospective tenants", [
    ["Courtyard", 21, "21"],
    ["Street", 12, "12"],
    ["Upper floor", 7, "7"],
  ], "Over half preferred the courtyard even with a smaller floor plan.", "Note that enquiries are not signed leases. Test price sensitivity in the next round.");
  await deck.feature(["One room", "before twelve"], "atrium", "02   /   Decision", ["Cost the sample fit-out.", "Test it with six local tenants.", "Return with signed estimates."], "Ask the committee to authorize a survey only. Bring the final cost plan back for a separate review.", true);
  return deck.pages;
}

export async function fieldwork() {
  const deck = presentation({
    name: "Wayside    /    Visitor study", paper: "#e8edbe", ink: "#183930", accent: "#739627", tint: "#d2dfa2", face: "Georgia",
  });
  const cover = deck.start("Research findings", "#ccdf7d", "Introduce a weekend travel study at two trailheads.");
  const heading = { face: "Georgia", color: "#152b21" };
  cover.text("WAYSIDE    /    FIELD STUDY     03", 32, 18, 592, 11, { ...heading, bold: true });
  cover.dot(856, 31, 29, "#254e33");
  cover.dot(891, 31, 29, "#839c3d");
  cover.text("A slower route", 28, 60, 869, 53, heading);
  cover.text("to the trail", 28, 130, 869, 53, { ...heading, italic: true });
  cover.text("What makes walkers choose a shared shuttle?", 32, 227, 842, 15, heading);
  await cover.photo("trail", 31, 287, 898, 253);

  deck.list("How we listened", ["Method", "Location", "Sample"], [
    ["Short survey", "Two trail entrances", "180 visitors"],
    ["Ride-along", "Morning bus route", "12 journeys"],
    ["Interview", "Station waiting room", "16 visitors"],
  ], "The three methods overlap. Keep the survey denominator separate from the interviews.");
  deck.bars("A ride home mattered most", "Main concern when choosing the shuttle   /   180 responses", [
    ["Last departure", 86, "86"],
    ["Ticket cost", 48, "48"],
    ["Space for gear", 29, "29"],
    ["Other", 17, "17"],
  ], "Nearly half of visitors worried about missing the return bus.", "Survey questions allowed one response. Show the counts before sharing the quote.");
  await deck.feature(["“What if I take", "the long loop?”"], "river", "03   /   Field interview", ["A walker missed the last bus", "in spring. This time she drove,", "even with a valid shuttle pass."], "Use this example to explain how uncertainty around the return journey shapes the decision.", true);
  deck.close(["Make the last bus", "easy to find."], "Post return times at the first fork and ask walkers to recall them.", "Field pilot    /    Two weekends    /    Lee & Omar", "Compare recall across the signed and unsigned entrances.");
  return deck.pages;
}

export async function nightshift() {
  const deck = presentation({
    name: "Night line    /    Short film", paper: "#111419", ink: "#f6ede0", accent: "#fc503f", tint: "#29222a", face: "Courier New",
  });
  const cover = deck.start("Storyboard pitch", "#13121c", "Pitch a short about a night bus passenger who misses her stop on purpose.");
  await cover.photo("nightbus", 0, 0, 960, 540);
  const type = { color: "#fff6ef", face: "Courier New", bold: true };
  cover.shape(45, 51, 73, 7, "#f33623");
  cover.text("NIGHT", 39, 90, 556, 72, type);
  cover.text("LINE", 39, 176, 556, 72, type);
  cover.shape(44, 318, 365, 44, "#13121c");
  cover.text("A short film by Eli Rhee", 51, 322, 355, 17, type);
  cover.text("STORYBOARD    /    06 MIN", 43, 458, 470, 13, type);

  await deck.feature(["The last bus", "leaves at ten."], "nightbus", "01    /    Premise", ["Mae has a letter to deliver.", "Her father drives the last bus.", "Neither speaks until the depot."], "Keep the camera on Mae when the driver recognises her.");
  await deck.strip("Three beats after dark", [
    ["facade", "01   Office", "A light goes out."],
    ["nightbus", "02   Window", "Mae sees her reflection."],
    ["desk", "03   Morning", "She leaves the letter."],
  ], "The cut to daylight takes us past the conversation. The letter is still sealed.");
  deck.list("A single night on location", ["Time", "Setup", "Lead"], [
    ["18:00", "Window reflections", "Camera"],
    ["20:30", "Passenger close-ups", "Director"],
    ["22:00", "Empty bus and wild sound", "Sound"],
    ["05:30", "Desk insert at first light", "Art"],
  ], "Confirm the route permit and allow an hour to reset the bus before the last setup.");
  deck.close(["Let the engine", "fill the silence."], "Screen the first cut once without music.", "Picture review    /    July 14    /    Edit suite 2", "Listen for the point where the engine cuts out. Decide whether the audience needs the final line.");
  return deck.pages;
}
