import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { presentation } from "./slide-pages";

export async function sprout() {
  const deck = presentation({
    name: "Canopy    /    Growth plan", paper: "#0e2519", ink: "#f5f5df", accent: "#ffca55", tint: "#234230", face: "Arial",
  });
  const cover = deck.start("Growth plan", "#0d2115", "Explain the plan to grow a local network of outdoor clubs.");
  const lemon = "#f9cf58", cyan = "#91dfec", green = "#27bc75", forest = "#215134";
  cover.dot(44, 52, 98, forest);
  cover.dot(153, 52, 98, cyan);
  await cover.photo("desk", 262, 52, 207, 98, ShapeTypeEnum.RoundRect);
  await cover.photo("summit", 44, 165, 315, 98, ShapeTypeEnum.RoundRect);
  cover.dot(371, 165, 98, lemon);
  cover.dot(44, 278, 98, green);
  cover.dot(153, 278, 98, "#418c40");
  await cover.photo("maker", 262, 278, 98, 98, ShapeTypeEnum.Ellipse);
  cover.dot(371, 278, 98, forest);
  cover.dot(44, 391, 98, cyan);
  cover.dot(153, 391, 98, lemon);
  await cover.photo("trail", 262, 391, 207, 98, ShapeTypeEnum.RoundRect);
  cover.text("Growth", 522, 132, 397, 53, { color: "#ffffff", bold: true });
  cover.text("plan", 522, 209, 397, 53, { color: "#ffffff", bold: true });
  cover.text("Canopy Clubs    /    Next year", 526, 346, 404, 14, { color: "#ffffff" });

  await deck.metrics("From 18 clubs to 24", "trail", ["+6", "480", "80%"], ["New clubs", "New members", "Renewal target"], "Each club has room for up to 80 new members. Discuss spare capacity.");
  deck.grid("Four ways to grow", [
    ["Recruit hosts", "Run two local open days.", "Invite experienced walkers."],
    ["Help people start", "Send a simple gear checklist.", "Give the first walk a buddy."],
    ["Retain members", "Offer a choice of weekend dates.", "Call after a missed session."],
    ["Bring a friend", "Give each member a guest pass.", "Track first visits separately."],
  ], "Select one lead for each activity and confirm how they will measure it.");
  deck.bars("Proposed annual budget", "Share of a $40,000 budget", [
    ["Host training", 40, "40%"],
    ["Open days", 30, "30%"],
    ["Equipment", 20, "20%"],
    ["Guest passes", 10, "10%"],
  ], "Training and open days together account for $28,000.", "Hold back equipment spend until the host roster is confirmed.");
  await deck.feature(["Start with", "two clubs"], "summit", "Next decision", ["Confirm a pair of hosts by May.", "Review attendance in July.", "Expand after the first renewals."], "Choose two districts with different travel times to test the format.", true);
  return deck.pages;
}

export async function tailwind() {
  const deck = presentation({
    name: "Vane   /   Field operations", paper: "#e2f4e9", ink: "#152e29", accent: "#4c9877", tint: "#c8e9df", face: "Georgia",
  });
  const cover = deck.start("Project pitch", "#231d19", "Pitch a monitoring service for independent wind farms.");
  await cover.photo("wind", 0, 0, 960, 540);
  const milk = { color: "#fffbf1", face: "Georgia" };
  cover.text("VANE   /   FIELD OPERATIONS", 44, 222, 484, 13, { color: milk.color, bold: true });
  cover.text("A clearer view", 38, 262, 725, 56, milk);
  cover.text("of every turbine", 38, 343, 770, 56, { ...milk, italic: true });
  cover.shape(45, 470, 210, 4, "#baf3da");

  await deck.feature(["One route,", "three visits"], "wind", "01    /    The problem", ["Crews visit three remote sites", "to check a single alert. They need", "a way to plan stops in advance."], "Walk through the last call-out. Ask how long the team spent in transit.");
  await deck.metrics("A pilot across the valley", "summit", ["3", "48", "12 weeks"], ["Participating sites", "Turbines monitored", "Trial duration"], "The pilot covers one full maintenance cycle at three neighbouring sites.");
  deck.list("How the service grows", ["Phase", "Offer", "Monthly fee"], [
    ["Trial", "Weekly route report", "Included"],
    ["Site", "Daily alert summary", "$480 per site"],
    ["Network", "Shared crew scheduling", "$1,100 per hub"],
  ], "These are sample prices for discussion. Validate staff costs after the pilot.");
  deck.close(["Find a fourth", "pilot partner."], "Bring one month of anonymised dispatch logs to the site visit.", "Field team   /   partners@vane.example", "Ask for a site visit and identify the person who can share route data.");
  return deck.pages;
}

export async function medialab() {
  const deck = presentation({
    name: "Room Edit   /   Partnerships", paper: "#fff3ae", ink: "#241c31", accent: "#ed6060", tint: "#f5cebd", face: "Arial Black",
  });
  const cover = deck.start("Media kit", "#fff0ae", "Introduce a home and fashion newsletter to prospective partners.");
  await cover.photo("fashion", 0, 0, 391, 540);
  await cover.photo("sofa", 391, 320, 569, 220);
  const poster = { face: "Impact", bold: true, color: "#201d29" };
  cover.text("ROOM EDIT", 415, 16, 514, 68, poster);
  cover.text("MEDIA KIT", 415, 106, 514, 68, poster);
  cover.text("STYLE AT HOME   /   PARTNER GUIDE", 423, 252, 482, 13, { bold: true, color: poster.color });

  await deck.metrics("A Sunday letter on living well", "sofa", ["38k", "62%", "14"], ["Subscribers", "Average open rate", "Cities covered"], "These sample figures refer to the last twelve issues.");
  deck.bars("What readers save", "Bookmarks by topic   /   Last 90 days", [
    ["Small interiors", 1820, "1,820"],
    ["Personal style", 1410, "1,410"],
    ["Independent shops", 960, "960"],
  ], "Interiors and style accounted for 3,230 saved stories.", "Treat saves as interest, not sales. Share examples with permission.");
  deck.list("Partnership formats", ["Format", "What we deliver", "Starting fee"], [
    ["One room", "A styled product photograph", "$900"],
    ["Studio visit", "Interview and photo story", "$2,400"],
    ["Seasonal series", "Three sponsored editions", "$5,800"],
  ], "All sponsorships are disclosed. Agree on usage rights and publication dates in advance.");
  await deck.feature(["Tell us what", "you make"], "fashion", "Next issue   /   October", ["Share a product sheet, dates", "and an approximate budget.", "hello@roomedit.example"], "Ask for the product story and a sample. Confirm the next editorial meeting.", true);
  return deck.pages;
}

export async function introduce() {
  const deck = presentation({
    name: "Patchwork   /   Studio profile", paper: "#fffdf3", ink: "#202322", accent: "#2383ee", tint: "#fce4a4", face: "Arial",
  });
  const cover = deck.start("Company profile", "#fffdf3", "Introduce an interdisciplinary team that builds learning spaces.");
  const green = "#69a238", orange = "#ff9e1a";
  await cover.photo("maker", 47, 43, 147, 147, ShapeTypeEnum.Ellipse);
  cover.shape(203, 43, 147, 147, orange, ShapeTypeEnum.Round2SameRect);
  cover.shape(47, 199, 147, 147, "#2283fc");
  cover.dot(203, 199, 147, "#44cdeb");
  cover.shape(47, 355, 147, 147, green, ShapeTypeEnum.Round2SameRect);
  await cover.photo("graduate", 203, 355, 147, 147, ShapeTypeEnum.RoundRect);
  cover.text("Meet", 427, 123, 461, 52, { bold: true });
  cover.text("Patchwork", 427, 197, 495, 52, { bold: true });
  cover.text("Learning spaces and exhibitions", 432, 337, 450, 16);

  await deck.metrics("A small studio with a wide reach", "atelier", ["12", "24", "6"], ["Designers and makers", "Rooms completed", "Partner schools"], "Explain which projects the studio led and which it delivered with partners.");
  await deck.strip("Inside our projects", [
    ["reading", "Read", "A library for two schools"],
    ["garden", "Grow", "An outdoor classroom"],
    ["wheel", "Make", "A shared ceramics room"],
  ], "Describe one design choice each teacher asked us to change.");
  deck.grid("From first visit to opening", [
    ["01    Listen", "Watch a class in session.", "Map how the room is used."],
    ["02    Draw", "Test two floor plans with staff.", "Build a full-size corner."],
    ["03    Make", "Source local materials.", "Invite pupils to choose colours."],
    ["04    Return", "Observe the first month.", "Adjust the busiest areas."],
  ], "Emphasise the return visit. It is included in the delivery plan.");
  deck.close(["Show us", "your space."], "Start with a floor plan and one thing your pupils want to change.", "Studio visits   /   hello@patchwork.example", "Invite the school team to book a visit with the lead designer.");
  return deck.pages;
}
