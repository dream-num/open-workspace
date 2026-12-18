import { white, type Publication } from "./pdf-layout";

export function designweek({ page }: Publication) {
  const lime = "#ddec55", ink = "#182d21", salmon = "#ff723e";
  const a = page(true);
  a.rect(0, 0, 842, 595, "#f3eee7");
  a.photo("arches", 25, 26, 411, 478);
  a.rect(461, 26, 82, 82, lime);
  a.rect(553, 26, 82, 82, salmon);
  a.rect(645, 26, 169, 82, ink);
  a.text("05 / 06 OCT", 663, 56, 143, 19, white, true);
  ["FORM", "& FIELD"].forEach((line, i) => a.text(line, 459, 161 + i * 74, 359, 76, ink, true));
  a.text("Design Festival", 462, 350, 349, 32, ink, true);
  a.text("Talks, studios and installations", 462, 418, 343, 17, ink);
  a.text("Foundry Hall   /   Riverside", 462, 461, 339, 17, ink);
  a.rect(25, 526, 789, 3, ink);
  a.text("WEEKEND PROGRAM", 25, 551, 390, 12, ink, true);
  a.text("OPEN  09.00 - 19.00    /    FREE ADMISSION", 480, 551, 334, 12, ink, true);
  const b = page(true);
  ["SATURDAY   /   05", "SUNDAY   /   06"].forEach((day, i) => {
    const x = 27 + i * 402;
    b.rect(x, 30, 383, 75, i ? salmon : lime);
    b.text(day, x + 17, 49, 350, 28, ink, true);
    const events = i ? ["Type on the move", "Print a city block", "Building with light", "Open critiques"]
      : ["Opening remarks", "Design in public", "New material lab", "After the archive"];
    events.forEach((title, j) => {
      const y = 144 + j * 94;
      b.text(["09.30", "11.00", "14.00", "16.30"][j], x, y + 4, 72, 14, ink, true);
      b.text(title, x + 84, y, 287, 20, ink, true);
      b.text(["Stage A", "Main gallery", "Studio 2", "Courtyard"][j], x + 84, y + 34, 256, 13, ink);
      b.rect(x, y + 71, 382, 1, ink);
    });
  });
  b.text("Workshops have 24 seats. Pick up a time slot at the welcome desk each morning.", 27, 539, 780, 15, ink);
}

export function identity({ page }: Publication) {
  const navy = "#0f2544", yellow = "#ffcf24";
  const a = page();
  a.rect(0, 0, 595, 842, yellow);
  a.rect(0, 741, 595, 101, navy);
  a.rect(44, 52, 105, 105, navy);
  a.text("F.", 59, 60, 84, 65, yellow, true);
  a.text("Foundry", 35, 289, 532, 105, navy, true);
  a.text("Visual identity", 40, 435, 515, 34, navy, true);
  a.text("The mark, palette and type system", 41, 499, 517, 18, navy);
  a.text("STUDIO MANUAL    /    EDITION 01", 42, 782, 500, 13, white, true);
  const b = page();
  b.text("The essentials", 37, 46, 525, 43, navy, true);
  b.text("01   Clear space", 38, 140, 498, 18, navy, true);
  b.rect(40, 195, 93, 93, navy);
  b.text("F.", 54, 202, 69, 58, yellow, true);
  b.paragraph("Keep a margin of half the square on all sides. Use the full mark above 24 pixels and keep the period visible.", 185, 196, 363, 15, navy);
  b.text("02   Color", 38, 347, 503, 18, navy, true);
  b.rect(40, 395, 254, 96, navy);
  b.rect(294, 395, 261, 96, yellow);
  b.text("#0F2544", 59, 430, 173, 16, white, true);
  b.text("#FFCF24", 314, 430, 173, 16, navy, true);
  b.text("03   Type", 38, 554, 500, 18, navy, true);
  b.text("Aa  012", 35, 609, 520, 72, navy, true);
  b.paragraph("Set headlines in Arial Bold. Use Arial Regular for descriptions. A single left edge keeps headlines and captions together.", 39, 720, 514, 14, navy);
}

export function facilitate({ page }: Publication) {
  const red = "#e34b2c";
  const a = page(true);
  a.rect(0, 0, 842, 595, red);
  a.photo("cutouts", 427, 0, 415, 595);
  a.text("FACILITATOR KIT    /    45 MIN", 30, 31, 365, 13, white, true);
  a.text("Make", 27, 141, 380, 91, white, true);
  a.text("it real.", 27, 236, 380, 91, white, true);
  a.text("A rapid prototyping lab", 31, 387, 354, 21, white);
  a.text("Teams of three   /   Paper, tape and a pen", 32, 537, 372, 13, white, true);
  const b = page(true);
  b.text("Test one assumption", 30, 23, 772, 40, red, true);
  b.paragraph("Pick a familiar task. Build the smallest paper version that a partner can try without instructions.", 32, 96, 778, 15);
  ["01    Sketch    /    15 min", "02    Observe    /    30 min"].forEach((title, i) => {
    const x = 32 + 396 * i;
    b.rect(x, 165, 377, 49, red);
    b.text(title, x + 13, 178, 352, 16, white, true);
    b.paragraph(i ? "Give the prototype to a new pair. Record the first pause and what they tried next." : "Draw the starting point and the moment a user knows the task is done.", x, 239, 364, 14);
    for (let j = 0; j < 5; j++) b.rect(x, 341 + j * 39, 375, 1, "#c6b8ae");
  });
  b.text("Close together    /    Circle one change to make before the next test.", 32, 539, 764, 15, red, true);
}

export function summer({ page }: Publication) {
  const blue = "#102e51", gold = "#ffcf30";
  const a = page();
  a.rect(0, 0, 595, 842, blue);
  a.rect(423, 0, 172, 422, gold);
  a.photo("cutouts", 0, 422, 595, 420);
  a.text("OPEN SCHOOL    /    2027", 32, 36, 348, 14, white, true);
  a.text("Summer", 28, 137, 376, 78, gold, true);
  a.text("studios", 28, 215, 374, 78, gold, true);
  a.text("A guide to short courses", 32, 354, 375, 20, white);
  a.text("01", 453, 41, 122, 64, blue, true);
  a.text("JUL", 451, 322, 124, 41, blue, true);
  const b = page();
  b.text("Choose a studio", 33, 33, 537, 42, blue, true);
  b.paragraph("Each course runs from Monday to Friday. Sessions start at 10 am and end at 4 pm. Materials are included in the fee.", 35, 114, 521, 15);
  const courses = [
    ["05 JUL", "Paper forms", "Build a small edition of prints using paper masks and two inks."],
    ["12 JUL", "Looking at light", "Make five portraits with one light and edit a contact sheet."],
    ["19 JUL", "Books by hand", "Fold, stitch and bind a notebook with a printed wrap."],
  ];
  courses.forEach(([when, title, detail], i) => {
    const y = 213 + i * 141;
    b.rect(35, y, 102, 90, gold);
    b.text(when, 48, y + 33, 81, 17, blue, true);
    b.text(title, 172, y, 382, 23, blue, true);
    b.paragraph(detail, 172, y + 43, 364, 14, blue);
  });
  b.rect(0, 652, 595, 190, blue);
  b.text("Apply by 28 May", 35, 687, 526, 23, gold, true);
  b.paragraph("Send your first and second choices to school@example.com. Each course has 12 places and costs $180.", 35, 744, 519, 15, white);
}

export function seasons({ page }: Publication) {
  const violet = "#2b2366", lilac = "#d2c7ff";
  const a = page(true);
  a.rect(0, 0, 842, 595, violet);
  a.text("ANNUAL PLAN     /     RETAIL", 32, 32, 456, 14, lilac, true);
  a.text("A year in store", 28, 74, 616, 60, white, true);
  a.text("2027", 663, 82, 151, 51, lilac);
  const quarters = [
    ["Q1", "JAN - MAR", "Listen", "Interview 24 shoppers", "Map returns", "Check wait times", "#f2ed79"],
    ["Q2", "APR - JUN", "Try", "Test two layouts", "Pilot store pickup", "Train floor leads", "#ffb481"],
    ["Q3", "JUL - SEP", "Expand", "Add three stores", "Audit shelf labels", "Set reorder points", lilac],
    ["Q4", "OCT - DEC", "Review", "Compare sales", "Survey the team", "Set next targets", "#8ce1cb"],
  ];
  a.rect(33, 231, 775, 3, white);
  quarters.forEach(([q, months, title, first, second, third, color], i) => {
    const x = 33 + 199 * i;
    a.rect(x, 200, 68, 66, color);
    a.text(q, x + 13, 217, 52, 26, violet, true);
    a.text(months, x, 300, 166, 13, color, true);
    a.text(title, x, 342, 167, 28, white, true);
    [first, second, third].forEach((detail, j) => {
      const y = 415 + 45 * j;
      a.rect(x, y + 4, 8, 8, color);
      a.text(detail, x + 17, y, 156, 14, white);
    });
  });
}
