import { HorizontalAlign } from "@univerjs/core";
import type { ISlidePage } from "@univerjs-pro/slides";
import type { Photograph } from "./starter-photos";
import { slideLayout } from "./slide-layout";

export interface SlideTheme {
  name: string;
  paper: string;
  ink: string;
  accent: string;
  tint: string;
  face: string;
}

type Entry = [string, string, string];
type Picture = [Photograph, string, string];
type Value = [string, number, string];

export function presentation(theme: SlideTheme) {
  const { name, paper, ink, accent, tint, face } = theme;
  const pages: ISlidePage[] = [];
  const right = HorizontalAlign.RIGHT;
  const headline = { face, color: ink, bold: face !== "Georgia" };
  function start(title: string, background: string, notes: string) {
    const layout = slideLayout(title, background, notes);
    pages.push(layout.page);
    return layout;
  }
  function section(title: string, notes: string) {
    const layout = start(title, paper, notes);
    const { text, shape } = layout;
    text(name.toUpperCase(), 48, 26, 570, 11, { color: ink, bold: true });
    text(String(pages.length).padStart(2, "0"), 835, 26, 78, 11, { color: ink, align: right, bold: true });
    shape(52, 62, 856, 2, ink);
    text(title, 46, 75, 868, 34, headline);
    return layout;
  }

  async function feature(title: string[], picture: Photograph, section: string, lines: string[], notes: string, reverse = false) {
    const layout = start(title.join(" "), paper, notes);
    const { text, photo, shape } = layout;
    const x = reverse ? 480 : 45;
    await photo(picture, reverse ? 0 : 526, 0, 434, 540);
    text(section.toUpperCase(), x, 36, 425, 11, { color: ink, bold: true });
    shape(x + 3, 82, 420, 3, accent);
    title.forEach((line, i) => text(line, x, 129 + i * 58, 431, 39, headline));
    lines.forEach((line, i) => text(line, x, 330 + i * 33, 431, 16, { color: ink }));
    text(name.toUpperCase(), x, 478, 427, 10, { color: ink, bold: true });
  }

  async function metrics(title: string, picture: Photograph, figures: Entry, labels: Entry, notes: string) {
    const { text, shape, photo } = section(title, notes);
    await photo(picture, 51, 162, 856, 181);
    figures.forEach((number, i) => {
      const left = 47 + i * 293;
      shape(left + 4, 369, 269, 4, accent);
      text(number, left, 383, 276, 40, headline);
      text(labels[i], left, 461, 276, 14, { color: ink });
    });
  }

  function bars(title: string, subtitle: string, data: Value[], finding: string, notes: string) {
    const { text, shape } = section(title, notes);
    text(subtitle, 48, 139, 862, 15, { color: ink });
    const peak = Math.max(...data.map(([, value]) => value));
    const step = 242 / data.length;
    data.forEach(([label, value, caption], i) => {
      const y = 199 + i * step;
      text(label, 47, y, 212, 16, { color: ink, bold: true });
      shape(274, y + 1, 485 * value / peak, 27, value === peak ? accent : ink);
      text(caption, 766, y - 1, 147, 17, { color: ink, align: right, bold: true });
    });
    shape(52, 447, 856, 54, tint);
    text(finding, 66, 458, 824, 16, { color: ink, bold: true });
  }

  function list(title: string, labels: Entry, rows: Entry[], notes: string) {
    const { text, shape } = section(title, notes);
    const x = [63, 300, 699], widths = [224, 384, 197];
    shape(51, 166, 856, 54, ink);
    labels.forEach((field, i) => text(field.toUpperCase(), x[i], 179, widths[i], 12, { color: paper, bold: true }));
    const step = Math.min(83, 274 / rows.length);
    rows.forEach((row, r) => {
      const y = 220 + step * r;
      if (r % 2 === 0) shape(51, y, 856, step, tint);
      row.forEach((value, i) => text(value, x[i], y + (step - 31) / 2, widths[i], 16, { bold: i === 0, color: ink }));
    });
  }

  function grid(title: string, cells: [string, string, string][], notes: string) {
    const { text, shape, dot } = section(title, notes);
    cells.forEach(([label, first, second], i) => {
      const x = 51 + 434 * (i % 2), y = 155 + 178 * Math.floor(i / 2);
      const solid = i === 0 || i === 3;
      shape(x, y, 422, 166, solid ? ink : tint);
      dot(x + 22, y + 26, 20, accent);
      const color = solid ? paper : ink;
      text(label, x + 51, y + 14, 354, 22, { color, bold: true });
      text(first, x + 18, y + 74, 389, 15, { color });
      text(second, x + 18, y + 109, 389, 15, { color });
    });
  }

  async function strip(title: string, pictures: Picture[], notes: string) {
    const { text, photo, shape } = section(title, notes);
    const step = 874 / pictures.length;
    for (const [i, [key, label, caption]] of pictures.entries()) {
      const x = 51 + step * i;
      await photo(key, x, 160, step - 18, 229);
      shape(x, 389, step - 18, 6, accent);
      text(label, x - 4, 411, step - 9, 19, { bold: true, color: ink });
      text(caption, x - 4, 458, step - 9, 14, { color: ink });
    }
  }

  function close(lines: string[], next: string, contact: string, notes: string) {
    const { text, shape, dot } = start(lines.join(" "), ink, notes);
    dot(788, 41, 116, accent);
    text(name.toUpperCase(), 49, 41, 680, 12, { color: paper, bold: true });
    lines.forEach((line, i) => text(line, 44, 145 + 81 * i, 860, 52, { ...headline, color: paper }));
    text(next, 49, 367, 857, 17, { color: paper });
    shape(53, 444, 854, 2, paper);
    text(contact, 49, 461, 857, 13, { color: paper, bold: true });
  }
  return { pages, start, feature, metrics, bars, list, grid, strip, close };
}
