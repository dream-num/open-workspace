import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { presentation } from "./slide-pages";

export async function glow() {
  const deck = presentation({
    name: "Lumen    /    Third quarter", paper: "#fcf3e9", ink: "#492218", accent: "#af321e", tint: "#f7dfd4", face: "Arial",
  });
  const cover = deck.start("Quarterly sales", "#451e15", "Review the first full quarter of sales for the portable light range.");
  await cover.photo("lamp", 0, 0, 960, 540);
  const ivory = { color: "#fff9ec", bold: true };
  cover.text("LUMEN    /    Q3", 48, 32, 410, 13, ivory);
  ["Quarterly", "sales", "report"].forEach((line, i) => cover.text(line, 43, 104 + i * 83, 551, 62, ivory));
  cover.shape(50, 443, 380, 2, "#fec9a9");
  cover.text("Portable lighting    /    July to September", 46, 456, 460, 14, { color: ivory.color });

  await deck.metrics("More lamps sold at full price", "sofa", ["$480k", "3,200", "$150"], ["Revenue", "Units sold", "Average selling price"], "Compare the full range at the same point last year. Exclude returns and sales tax.");
  deck.bars("The desk lamp made half of sales", "Net sales by collection   /   USD", [
    ["Desk", 240, "$240k"],
    ["Travel", 144, "$144k"],
    ["Bedside", 96, "$96k"],
  ], "Two in five sales came from the walnut and cherry finishes.", "Ask which finishes should stay in stock through winter.");
  deck.list("From first visit to checkout", ["Stage", "Quarterly total", "Share of visits"], [
    ["Product page", "80,000 visits", "100%"],
    ["Added to basket", "12,000 visits", "15%"],
    ["Started checkout", "6,400 visits", "8%"],
    ["Bought a lamp", "3,200 visits", "4%"],
  ], "Each final purchase contained one lamp. Count each stage once per visit.");
  await deck.feature(["Let buyers", "compare light"], "lamp", "04    /    Next quarter", ["Shoot both brightness settings.", "Compare checkout completion.", "Review results on November 5."], "Ask Priya to own the photography test and Ben to report the conversion figures.", true);
  return deck.pages;
}

export async function boldstudio() {
  const deck = presentation({
    name: "Turn Studio    /    Proposal", paper: "#ffe7ee", ink: "#431131", accent: "#ff623b", tint: "#f6bfdc", face: "Arial Black",
  });
  const cover = deck.start("Service proposal", "#e7b1e1", "Introduce the proposed campaign for a neighbourhood bakery.");
  await cover.photo("maker", 0, 0, 453, 540);
  const type = { face: "Arial Black", color: "#410827", bold: true };
  cover.dot(416, 364, 76, "#98bbff");
  cover.dot(699, 44, 38, "#fc5632");
  cover.text("TURN STUDIO", 508, 43, 188, 13, type);
  ["A brighter", "start to", "the day"].forEach((line, i) => cover.text(line, 506, 132 + i * 63, 427, 42, type));
  cover.text("Brand proposal for Dawn Bakery", 510, 414, 398, 15, { color: type.color, bold: true });

  await deck.feature(["A bakery", "people can find"], "swatch", "01    /    Our brief", ["The shop opens before sunrise.", "We will test the window sign", "from the bus stop at 6 am."], "Begin with the route new customers walk from the stop.");
  await deck.strip("Three things we will make", [
    ["swatch", "01    Identity", "Colour and lettering"],
    ["desk", "02    Menu", "Two sizes for print"],
    ["baristas", "03    Guide", "A handover for the team"],
  ], "Point out the two rounds of revisions included in the fee.");
  deck.list("Scope and estimate", ["Work", "Delivery", "Fee"], [
    ["Identity", "Digital master files", "$2,400"],
    ["Menu", "Print-ready layouts", "$950"],
    ["Team guide", "Illustrated handbook", "$650"],
    ["Project total", "Excludes printing", "$4,000"],
  ], "Agree on a deposit of half the fee before starting artwork.");
  deck.close(["Meet us at", "the bakery."], "Bring the current menu and the dimensions of the shop window.", "October 8    /    06:00    /    hello@turn.example", "Invite the owner and the person who updates the daily menu.");
  return deck.pages;
}

export async function swot() {
  const deck = presentation({
    name: "Cell One    /    Strategy", paper: "#111526", ink: "#eff4fe", accent: "#8da6ff", tint: "#242d48", face: "Arial",
  });
  const cover = deck.start("SWOT analysis", "#060a14", "Evaluate an expansion into small commercial solar installations.");
  await cover.photo("panels", 0, 0, 960, 540);
  const blue = { color: "#93b6ff", face: "Arial Black", bold: true };
  cover.text("SWOT", 37, 165, 517, 73, blue);
  cover.text("Analysis", 37, 257, 627, 73, blue);
  cover.text("Rooftop solar for small businesses", 42, 399, 605, 17, { color: "#ffffff", bold: true });
  cover.text("CELL ONE    /    MARKET REVIEW", 42, 459, 605, 11, { color: "#ffffff" });

  deck.grid("Four factors shape the choice", [
    ["Strength", "Installer teams already cover", "all three target districts."],
    ["Weakness", "Only one engineer can sign off", "a commercial installation."],
    ["Opportunity", "Nine shops asked for a quote", "during the pilot month."],
    ["Threat", "A six-week equipment delay", "could push work into winter."],
  ], "Separate the internal constraints from the market signals.");
  deck.bars("Which jobs can start soon?", "Sites that passed the first survey", [
    ["Neighbourhood shops", 6, "6 sites"],
    ["Workshops", 4, "4 sites"],
    ["Small offices", 2, "2 sites"],
  ], "Shops represent six of the twelve viable roofs.", "The current list includes both inbound requests and outreach.");
  deck.list("What we can change", ["Constraint", "Response", "Owner"], [
    ["Limited sign-off", "Train a second engineer", "Rae"],
    ["Supply lead time", "Reserve two small batches", "Jan"],
    ["New customer group", "Run a shop-owner clinic", "Cam"],
  ], "Ask each lead to confirm dates before committing to the trial.");
  deck.close(["Pilot six roofs", "in one district."], "Confirm supply and sign-off capacity before accepting deposits.", "Operations council    /    August 7", "Return to the matrix if either condition fails.");
  return deck.pages;
}

export async function perspective() {
  const deck = presentation({
    name: "Reading lab    /    Lesson 03", paper: "#fff5df", ink: "#39251f", accent: "#ea8237", tint: "#f7dfac", face: "Georgia",
  });
  const cover = deck.start("Lesson plan", "#f1c465", "Teach point of view by changing who tells the same story.");
  const ink = "#362218";
  cover.text("READING LAB     /     LESSON 03", 40, 43, 474, 12, { color: ink, bold: true });
  cover.text("Whose story", 37, 178, 539, 49, { face: "Georgia", color: ink });
  cover.text("is it?", 37, 247, 539, 49, { face: "Georgia", color: ink, italic: true });
  cover.text("A lesson in point of view", 41, 386, 519, 17, { color: ink });
  cover.shape(630, 76, 240, 356, "#fff0d2");
  cover.dot(586, 108, 111, "#ed7243");
  cover.shape(569, 229, 337, 195, ink, ShapeTypeEnum.RoundRect);
  for (const x of [577, 741]) {
    cover.shape(x, 212, 157, 197, ink, ShapeTypeEnum.RoundRect);
    cover.shape(x + 5, 217, 147, 187, "#fff9e8", ShapeTypeEnum.RoundRect);
    [0, 1, 2, 3].forEach(i => cover.shape(x + 24, 270 + i * 23, i === 3 ? 65 : 101, 4, ink));
  }

  await deck.feature(["Two people.", "One suitcase."], "reading", "01    /    Read aloud", ["I found a suitcase by the door.", "The lock was broken.", "I knew who had been here."], "Ask the class which words reveal what the narrator believes.");
  deck.grid("What do we actually know?", [
    ["Observation", "There is a suitcase by a door.", "The lock has been broken."],
    ["Assumption", "Someone else left it there.", "The owner wanted it locked."],
    ["Missing detail", "Who owns the suitcase?", "When did the lock break?"],
    ["New voice", "Let the owner tell the story.", "Keep the door and the lock."],
  ], "Give pairs one minute to separate statements from inferences.");
  deck.list("Rewrite the scene", ["Time", "Task", "Work with"], [
    ["2 minutes", "Choose the second narrator", "Your partner"],
    ["5 minutes", "Write three new sentences", "On your own"],
    ["3 minutes", "Compare what each voice knows", "Your partner"],
  ], "Leave the opening passage on the board throughout the exercise.");
  await deck.feature(["Read both", "versions aloud"], "desk", "04    /    Exit ticket", ["Underline one changed detail.", "Explain why it changed.", "Bring both drafts next class."], "Collect one sentence that shows how a new narrator changes the story.", true);
  return deck.pages;
}
