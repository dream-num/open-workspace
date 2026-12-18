import type { CSSProperties } from "react";
import type { MiniatureProps } from "@open-workspace/client-core/apps";
import { PlainMiniature } from "@open-workspace/client-core/Miniature";
import { useLocale } from "@open-workspace/client-core/i18n";
import { starterCovers } from "./starter-covers";
import { localTemplate, templateStyles } from "./templates";

/** A heading in a document preview: a short line that does not end like a sentence. */
const isHeading = (line: string) => line.length < 30 && !/[.?!,:;\u3002\uff1f\uff01\uff0c\uff1a\uff1b]$/.test(line);

type Cell = string | number;

/**
 * What a template cell shows once the spreadsheet has calculated it. Templates use only the few formula
 * shapes below, so the miniature can show their results without loading the formula engine.
 */
function display(rows: Cell[][], cell: Cell, depth = 0): Cell {
  if (typeof cell !== "string" || !cell.startsWith("=") || depth > 8) return cell;
  const at = (column: string, row: string) => display(rows, rows[Number(row) - 1]?.[column.charCodeAt(0) - 65] ?? "", depth + 1);
  const number = (column: string, row: string) => Number(at(column, row)) || 0;
  const range = (column: string, from: string, to: string) =>
    Array.from({ length: Number(to) - Number(from) + 1 }, (_, index) => at(column, String(Number(from) + index)));
  let match = /^=([A-Z])(\d+)-([A-Z])(\d+)$/.exec(cell);
  if (match) return number(match[1], match[2]) - number(match[3], match[4]);
  match = /^=MAX\(0,([A-Z])(\d+)-([A-Z])(\d+)\)$/.exec(cell);
  if (match) return Math.max(0, number(match[1], match[2]) - number(match[3], match[4]));
  match = /^=SUM\(([A-Z])(\d+):\1(\d+)\)$/.exec(cell);
  if (match) return range(match[1], match[2], match[3]).reduce<number>((sum, value) => sum + (Number(value) || 0), 0);
  match = /^=COUNTIF\(([A-Z])(\d+):\1(\d+),"(.*)"\)$/.exec(cell);
  if (match) return range(match[1], match[2], match[3]).filter((value) => value === match![4]).length;
  return "";
}

/**
 * The miniature of a file or a template, drawn from the template definition or from the text preview the editor
 * saved. It fills its parent, which sets the proportions: a page for Docs, a slide for Slides, and so on.
 */
export function Thumbnail({ kind, templateId, preview }: MiniatureProps) {
  const locale = useLocale();
  const template = localTemplate(templateId, locale);
  if (preview === undefined && template?.kind === kind && Object.hasOwn(starterCovers, template.id)) {
    const cover = starterCovers[template.id];
    return <img src={locale === "zh-CN" ? cover.zh : cover.en} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }}/>;
  }
  const colors = template && templateStyles[template.style];
  const style = colors && { "--accent": colors.accent, "--tint": colors.tint } as CSSProperties;

  if (kind === "doc" || kind === "smartdoc") {
    const [title, ...lines] = preview !== undefined ? preview.split("\n") : template?.lines ?? [];
    return <span className="ph-thumb" style={style} aria-hidden><span className="ph-thumb-doc">
      {title && <strong>{title}</strong>}
      {lines.slice(0, 12).map((line, index) => isHeading(line) ? <b key={index}>{line}</b> : <span key={index}>{line}</span>)}
    </span></span>;
  }
  if (kind === "sheet") {
    const rows: Cell[][] = preview ? preview.split("\n").map((line) => line.split("\t")) : template?.rows ?? [];
    const columns = Math.max(5, ...rows.map((row) => row.length));
    // Empty rows continue the grid to the bottom edge, as a spreadsheet does.
    const grid = Array.from({ length: 24 }, (_, row) => Array.from({ length: columns }, (_, column) => rows[row]?.[column] ?? ""));
    return <span className="ph-thumb" style={style} aria-hidden><table className={`ph-thumb-sheet ${template ? "styled" : ""}`}><tbody>
      {grid.map((row, index) => <tr key={index}>{row.slice(0, 6).map((cell, column) =>
        <td key={column}>{display(rows, cell)}</td>)}</tr>)}
    </tbody></table></span>;
  }
  if (kind === "slide") {
    const [title, subtitle] = preview ? preview.split("\n") : [template?.slides?.[0]?.title, template?.slides?.[0]?.subtitle];
    return <span className="ph-thumb" style={style} aria-hidden><span className={`ph-thumb-slide ${template ? "styled" : ""}`}>
      {title && <strong>{title}</strong>}
      {subtitle && <span>{subtitle}</span>}
    </span></span>;
  }
  // A Smart Table saves the names of its tables; they sit as tabs under the glyph. Whiteboards and PDFs save no
  // content preview yet.
  const names = kind === "base" && preview ? preview.split("\n").filter(Boolean).slice(0, 3) : [];
  return <PlainMiniature kind={kind}>
    {names.length > 0 && <span className="ph-thumb-tabs">{names.map((name, index) => <i key={index}>{name}</i>)}</span>}
  </PlainMiniature>;
}
