import { serif, white, type Publication } from "./pdf-layout";

export function archive({ page }: Publication) {
  const blue = "#0a1525", gold = "#f0bf73";
  const a = page();
  a.rect(0, 0, 595, 842, blue);
  a.text("CARVED", 31, 35, 541, 72, gold, true);
  a.text("An exhibition of wood and memory", 35, 132, 536, 21, white);
  a.photo("bird", 0, 207, 595, 399);
  a.text("The listening bird", 36, 662, 526, 32, gold, false, serif);
  a.text("Works in focus    /    Gallery 04", 36, 726, 496, 14, white);
  a.text("12 MAY   -   20 AUGUST", 36, 786, 506, 11, gold, true);
  const b = page();
  b.text("01    /    OBJECT STUDY", 37, 36, 516, 12, blue, true);
  b.text("Reading the grain", 34, 87, 531, 42, blue, true);
  b.photo("bird", 37, 173, 520, 230);
  b.text("The listening bird     /     Carved pearwood, oil and wax", 37, 424, 520, 13, blue, true);
  b.paragraph("One continuous piece of pearwood forms the bill, body and foot. Look for the diagonal grain that runs from the eye to the tail. The maker left it visible between the rows of notches.", 37, 486, 520, 16, blue);
  b.rect(37, 623, 520, 2, blue);
  b.text("Look again", 37, 653, 509, 22, blue, true);
  b.paragraph("Step to the left of the case. The raking light turns each carved spiral into a shadow drawing. Where does the bird end and the pattern begin?", 37, 705, 510, 15, blue);
}

export function postmark({ page }: Publication) {
  const ink = "#211c51", pink = "#ffbabe";
  const a = page();
  a.rect(0, 0, 595, 842, "#f4ecda");
  a.text("PORT    /    NO. 01", 34, 36, 368, 11, ink, true);
  a.text("A city on foot", 30, 75, 542, 74, ink, true);
  a.photo("palm", 34, 201, 329, 271);
  a.photo("loft", 374, 201, 187, 179);
  a.rect(374, 391, 187, 81, pink);
  a.text("24 HRS", 397, 410, 148, 29, ink, true);
  a.photo("nightbus", 235, 483, 326, 230);
  a.photo("garden", 34, 483, 190, 230);
  a.text("From the market to the harbor", 34, 756, 535, 24, ink, true);
  const b = page();
  b.rect(0, 0, 595, 842, pink);
  b.text("One long Saturday", 35, 44, 523, 44, ink, true);
  const stops = [
    ["08.30", "Market Hall", "Buy a warm roll and fresh fruit, then take the west exit to the flower stalls."],
    ["10.00", "Palm Arcade", "Follow the tiled path under the balconies. Look up at the painted ceilings."],
    ["12.30", "Mill Lane", "Stop at the old warehouse for lunch and visit the print studio upstairs."],
    ["15.00", "Riverside", "Walk the quiet bank past the ferry pier and take the steps to the rose garden."],
    ["18.30", "Harbor lights", "Watch the sun fall behind the concert hall. Bus 4 returns to the market."],
  ];
  stops.forEach(([time, name, detail], i) => {
    const y = 151 + i * 120;
    b.rect(35, y - 16, 526, 1, ink);
    b.text(time, 35, y, 111, 20, ink, true);
    b.text(name, 165, y, 394, 20, ink, true);
    b.paragraph(detail, 165, y + 35, 393, 13, ink);
  });
  b.text("4.2 KM    /    START AND FINISH AT MARKET HALL", 35, 777, 516, 12, ink, true);
}

export function orchard({ page }: Publication) {
  const green = "#1b4938", blush = "#ffd7ca";
  const a = page();
  a.rect(0, 0, 595, 842, green);
  a.rect(16, 16, 563, 810, blush);
  a.text("THE WALLED GARDEN", 44, 55, 501, 14, green, true);
  a.text("Poppy", 36, 113, 526, 96, green, false, serif);
  a.photo("poppies", 40, 280, 515, 381);
  a.text("A midsummer supper", 41, 696, 517, 28, green, false, serif);
  a.text("THURSDAY TO SUNDAY    /    FROM 6 PM", 43, 767, 500, 12, green, true);
  const b = page();
  b.rect(0, 0, 595, 842, blush);
  b.text("From the garden", 35, 37, 525, 46, green, false, serif);
  const menu = [
    ["Pea soup", "Mint, lemon oil and toasted rye", "$9"],
    ["Heritage tomatoes", "With torn basil and fresh cheese", "$14"],
    ["Roast squash", "Sage butter and smoked almonds", "$19"],
    ["Charred trout", "Fennel, new potatoes and sorrel", "$24"],
    ["Apricot tart", "Rosemary cream and honey", "$11"],
    ["Lemon verbena soda", "Citrus peel and sparkling water", "$6"],
  ];
  menu.forEach(([name, note, price], i) => {
    const y = 154 + 101 * i;
    b.rect(38, y - 14, 514, 1, green);
    b.text(name, 38, y, 398, 21, green, true);
    b.text(price, 490, y, 63, 21, green, true);
    b.text(note, 38, y + 39, 484, 14, green);
  });
  b.text("Please tell the team about any allergies when you order.", 38, 783, 523, 13, green);
}

export function farmfold({ page }: Publication) {
  const fern = "#18483a", wheat = "#ffd46c", paper = "#fff5df";
  const a = page(true);
  a.rect(0, 0, 842, 595, paper);
  a.rect(280, 0, 281, 595, fern);
  a.photo("garden", 0, 307, 280, 288);
  a.photo("farm", 561, 0, 281, 310);
  a.text("Take a share", 23, 42, 233, 30, fern, true);
  a.paragraph("Pick up a box of vegetables every Saturday from June through October. Your share helps us plan how much to sow in spring.", 24, 109, 226, 15, fern);
  a.text("Visit us", 304, 42, 233, 30, wheat, true);
  a.text("THE BARN", 305, 135, 223, 13, wheat, true);
  a.paragraph("26 Willow Lane, East Vale. Follow the lane past the pond and look for the yellow gate.", 305, 165, 224, 15, white);
  a.text("OPEN HOURS", 305, 308, 223, 13, wheat, true);
  a.paragraph("Saturday, 9 am to 2 pm. Bring a bag for your produce.", 305, 343, 225, 15, white);
  a.text("farm@example.com", 305, 528, 226, 17, white, true);
  a.rect(561, 310, 281, 285, wheat);
  a.text("East Vale", 583, 348, 239, 46, fern, true);
  a.text("Farm", 583, 398, 239, 46, fern, true);
  a.text("A season in the fields", 585, 529, 233, 17, fern);
  const b = page(true);
  b.rect(0, 0, 842, 595, paper);
  const panels = [
    ["01", "Spring", "Sow", "Peas and radishes start under cover. As the soil warms, we plant lettuce between the rows.", "Join the seed swap", "12 April   /   10 am"],
    ["02", "Summer", "Pick", "The first tomatoes ripen in July. We pick before the heat of the day and pack each box in the shade.", "Tour the tunnels", "19 July   /   9 am"],
    ["03", "Autumn", "Save", "We store squash in the barn, set aside beans for seed and sow winter rye in the empty beds.", "Make a seed packet", "11 October   /   Noon"],
  ];
  panels.forEach(([n, title, action, body, event, date], i) => {
    const x = [24, 304, 585][i];
    b.rect(x, 40, 230, 6, fern);
    b.text(n, x, 69, 69, 22, fern, true);
    b.text(title, x + 61, 69, 165, 22, fern);
    b.text(action, x - 2, 155, 230, 56, fern, true);
    b.paragraph(body, x, 258, 224, 15, fern);
    b.rect(x, 443, 230, 106, wheat);
    b.text(event, x + 12, 465, 206, 17, fern, true);
    b.text(date, x + 12, 505, 206, 14, fern);
  });
}

export function imprint({ page }: Publication) {
  const black = "#191715", cream = "#f5f1ea";
  const a = page();
  a.rect(0, 0, 595, 842, black);
  a.photo("veil", 0, 162, 595, 595);
  a.text("IMPRINT", 22, 3, 556, 127, cream, true, serif);
  a.text("ISSUE    08", 27, 788, 125, 14, cream, true);
  a.text("The shape of shade", 322, 779, 249, 25, cream, false, serif);
  const b = page();
  b.rect(0, 0, 595, 842, cream);
  b.text("STUDIO VISIT   /   MIRA LIN", 28, 28, 388, 12, black, true);
  b.text("02", 534, 28, 44, 12, black);
  b.photo("milliner", 28, 82, 298, 324);
  b.photo("fashion", 336, 82, 231, 324);
  b.text("A softer edge", 26, 447, 542, 59, black, false, serif);
  b.paragraph("At the window, Mira turns a brim until its shadow reaches the collar. One more stitch and the fabric will hold that curve on its own.", 29, 550, 246, 15, black);
  b.paragraph("For the second look she swaps stiff canvas for a loose weave. The outline stays the same, but light begins to slip through.", 314, 550, 249, 15, black);
  b.rect(29, 750, 537, 1, black);
  b.text("Photography by Rae Kim    /    Styling by Lila Moore", 29, 781, 530, 13, black);
}
