import { dark, serif, white, type Publication } from "./pdf-layout";

export function specimen({ page }: Publication) {
  const teal = "#106366";
  const a = page();
  a.text("NORTH    /    PRODUCT NOTES", 35, 35, 535, 12, teal, true);
  a.text("Arc table lamp", 33, 81, 524, 52, dark, true);
  a.photo("lamp", 36, 178, 523, 266);
  a.text("A smaller pool of light", 35, 481, 520, 24, teal, true);
  a.paragraph("A low shade keeps the light close to a book or bedside table. The flat base slips beneath a stack of paper and the switch sits within easy reach.", 36, 537, 235, 14);
  [["Finish", "Oxide red"], ["Height", "32 cm"], ["Diameter", "24 cm"], ["Cable", "1.8 m"]].forEach(([key, value], i) => {
    const y = 538 + i * 41;
    a.rect(309, y - 9, 248, 1, teal);
    a.text(key, 309, y, 104, 14, teal, true);
    a.text(value, 441, y, 114, 14);
  });
  a.rect(0, 743, 595, 99, teal);
  a.text("$185    /    L-305", 35, 773, 273, 19, white, true);
  a.text("Orders    studio@example.com", 314, 780, 245, 13, white);
}

export function ratecard({ page }: Publication) {
  const rust = "#9c482c";
  const a = page();
  a.text("TABLE   /   04", 35, 37, 302, 14, rust, true);
  a.text("MEDIA KIT", 444, 37, 112, 14, rust, true);
  a.text("Gather", 31, 73, 547, 92, rust, false, serif);
  a.text("Stories about food, the people who make it and the places we meet.", 36, 202, 518, 15);
  a.photo("baristas", 36, 258, 298, 267);
  a.photo("ginger", 342, 258, 217, 267);
  a.photo("matcha", 36, 533, 193, 172);
  a.photo("pour", 237, 533, 322, 172);
  a.text("Audience and advertising", 35, 754, 328, 17, dark, true);
  a.text("Spring   /   Summer", 401, 756, 158, 14, rust, true);
  const b = page();
  b.rect(0, 0, 595, 842, "#fcf3e8");
  b.text("Working together", 34, 44, 525, 44, rust, true);
  b.paragraph("Each Friday, 18,400 readers receive a recipe, a short interview and a guide to one neighborhood.", 36, 132, 503, 17);
  const slots = [
    ["Newsletter", "$650", "One 60-word placement, a product photograph and a direct link."],
    ["Studio visit", "$1,800", "An edited interview, five original photographs and two social posts."],
    ["Season partner", "$4,200", "Four newsletter placements and one studio visit over eight weeks."],
  ];
  slots.forEach(([title, price, detail], i) => {
    const y = 250 + i * 141;
    b.rect(35, y - 18, 525, 1, rust);
    b.text(title, 35, y, 332, 24, dark, true);
    b.text(price, 433, y, 122, 24, rust, true);
    b.paragraph(detail, 35, y + 47, 429, 14);
  });
  b.text("Booking    /    media@example.com", 35, 722, 528, 20, rust, true);
  b.text("Rates in USD. Reserve a slot three weeks before publication.", 35, 772, 528, 13);
}

export function furnish({ page }: Publication) {
  const ochre = "#864b28", linen = "#f2eee5";
  const a = page();
  a.rect(0, 0, 595, 842, linen);
  a.text("STILL     /     HOME", 38, 32, 300, 12, ochre, true);
  a.text("COLLECTION 03", 449, 32, 126, 12, ochre, true);
  a.photo("sofa", 38, 82, 519, 567);
  a.text("Rooms at rest", 33, 683, 533, 54, dark, false, serif);
  a.text("Soft shapes in ochre, oak and linen", 40, 780, 482, 15, ochre);
  const b = page();
  b.text("Selected pieces", 35, 29, 524, 36, dark, false, serif);
  const pieces = [
    ["sofa", "Dune", "Two-seat sofa", "192 x 89 x 73 cm", "Ochre velvet", "$1,860"],
    ["lamp", "Arc", "Table lamp", "24 x 24 x 32 cm", "Oxide red", "$185"],
    ["swatch", "Palette", "Material samples", "15 x 20 cm", "Set of eight", "$72"],
  ] as const;
  pieces.forEach(([image, title, type, size, finish, price], i) => {
    const y = 115 + i * 211;
    b.photo(image, 35, y, 254, 184);
    b.text(title, 316, y + 7, 230, 26, ochre, true);
    [type, size, finish, price].forEach((item, j) => b.text(item, 317, y + 62 + j * 29, 228, 14, dark, j === 3));
  });
  b.rect(35, 752, 527, 1, ochre);
  b.text("Orders    /    home@example.com     /     Allow six weeks for upholstered pieces.", 35, 779, 528, 12, ochre);
}

export function nocturne({ page }: Publication) {
  const night = "#231338", pink = "#ff9ad9";
  const a = page();
  a.rect(0, 0, 595, 842, night);
  a.photo("opera", 0, 283, 595, 474);
  a.text("RIVER HALL      /      18 OCTOBER", 34, 34, 521, 15, pink, true);
  a.text("Nocturne", 28, 98, 540, 109, white, true);
  a.text("Music and film on the waterfront", 35, 231, 514, 21, pink);
  a.text("PARTNERSHIP PROSPECTUS", 36, 788, 324, 13, white, true);
  a.text("EDITION     04", 455, 788, 116, 13, pink, true);
  const b = page();
  b.rect(0, 0, 595, 842, night);
  b.text("Join the program", 33, 34, 529, 48, white, true);
  b.paragraph("Fund a live score for a local short film. Last year, our three screenings welcomed 840 guests and paid 12 musicians.", 36, 122, 491, 17, pink);
  const levels = [
    ["Lead", "$8,000", "Commission a new score and join the director on stage. Includes 20 reserved seats."],
    ["Screen", "$3,000", "Host the first screening and appear in its film credits. Includes ten reserved seats."],
    ["Access", "$1,000", "Provide 50 free tickets for music students. Includes four reserved seats and a program credit."],
  ];
  levels.forEach(([name, fee, value], i) => {
    const y = 243 + 131 * i;
    b.rect(35, y, 522, 1, pink);
    b.text(name, 36, y + 22, 175, 23, white, true);
    b.text(fee, 36, y + 65, 175, 17, pink);
    b.paragraph(value, 233, y + 24, 320, 15, white);
  });
  b.rect(0, 678, 595, 164, pink);
  b.text("Reserve by 12 August", 35, 712, 512, 25, night, true);
  b.text("Partnerships    /    riverhall@example.com", 36, 767, 510, 16, night);
}

export function foresee({ page }: Publication) {
  const blue = "#18347c", lemon = "#ffd13c";
  const a = page();
  a.rect(0, 0, 595, 842, lemon);
  a.text("DESIGN SIGNALS     /     ISSUE 07", 33, 29, 507, 14, blue, true);
  a.text("More play.", 24, 69, 548, 96, blue, true);
  a.photo("monster", 0, 201, 595, 335);
  a.rect(0, 536, 595, 306, blue);
  a.text("Small experiments in print", 31, 565, 538, 29, white, true);
  const signals = [
    ["01", "Rough edges", "Leave one cut line visible to show how a shape was made."],
    ["02", "Big characters", "Give the mascot half the cover and move the copy to the back."],
    ["03", "Two inks", "Overlap transparent colors to discover a third."],
  ];
  signals.forEach(([n, label, body], i) => {
    const y = 638 + i * 63;
    a.text(n, 33, y, 42, 15, lemon, true);
    a.text(label, 79, y, 159, 15, white, true);
    a.paragraph(body, 243, y, 318, 13, white);
  });
}
