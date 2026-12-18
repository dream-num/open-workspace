/** A visual is data only. In particular a label cannot specify a route, a tool or a handler. */
export type Series = { name: string; values: number[] };
export type Chart = { kind: "bar" | "line" | "pie"; title: string; labels: string[]; series: Series[]; unit?: string };
export type Item = { label: string; text: string; progress?: number; image?: string };
export type Collection = { kind: "metrics" | "timeline" | "columns" | "tabs" | "details" | "gallery"; title: string; items: Item[] };
export type Field = { label: string; type: "text" | "number" | "select" | "date" | "time"; options?: string[] };
export type AnswerForm = { kind: "form"; title: string; fields: Field[] };
export type Visual = Chart | Collection | AnswerForm;

function short(value: unknown, limit = 100): value is string {
  return typeof value === "string" && value.length <= limit && Boolean(value.trim());
}

function list(value: unknown, limit: number): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.length <= limit;
}

function labels(value: unknown, limit: number): value is string[] {
  return list(value, limit) && value.every(item => short(item, 60)) && new Set(value).size === value.length;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function field(value: unknown): value is Field {
  if (!record(value) || !short(value.label, 60)) return false;
  if (value.type === "select") return labels(value.options, 12);
  if (value.options !== undefined) return false;
  return value.type === "text" || value.type === "number" || value.type === "date" || value.type === "time";
}

function item(value: unknown): value is Item {
  if (!record(value) || !short(value.label) || !short(value.text, 1600)) return false;
  if (value.image !== undefined && !short(value.image, 180)) return false;
  const p = value.progress;
  return p === undefined || (typeof p === "number" && p >= 0 && p <= 100);
}

/** Only return properties the renderer consumes. Invalid or oversized data stays a code example. */
export function visual(source: string, impliedKind?: "form"): Visual | undefined {
  if (source.length > 24_000) return;
  let value: unknown;
  try { value = JSON.parse(source); } catch { return; }
  if (!record(value) || !short(value.title)) return;
  // Some providers put the form kind on the fence. Still require the same validated fields.
  if (impliedKind && value.kind !== undefined && value.kind !== impliedKind) return;
  const { kind = impliedKind, title, items, fields, unit } = value;
  let { labels: axis, series } = value;
  if ((kind === "bar" || kind === "line" || kind === "pie") && axis === undefined && series === undefined) {
    // A single series can arrive as one label/value pair per point. Use the
    // same axis and value checks below. Never extract numbers from prose.
    if (!list(items, 24) || !items.every(record)) return;
    if (unit === undefined && items.length <= 12 && items.every(item)) return { kind: "columns", title, items };
    if (items.some(point => point.text !== undefined)) return;
    axis = items.map(point => point.label);
    series = [{ name: title, values: items.map(point => point.value) }];
  }
  // Numeric comparisons sometimes arrive as a chart matrix. Validate the matrix
  // before transposing it into one text column per option.
  if (kind === "bar" || kind === "line" || kind === "pie" || (kind === "columns" && items === undefined)) {
    if (!labels(axis, kind === "pie" ? 8 : kind === "columns" ? 12 : 24) || !list(series, 6)) return;
    if (unit !== undefined && (typeof unit !== "string" || unit.length > 20)) return;
    const data: Series[] = [];
    for (const row of series) {
      if (!record(row) || !short(row.name, 60) || !Array.isArray(row.values) || row.values.length !== axis.length) return;
      if (!row.values.every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER)) return;
      if (kind === "pie" && (row.values.some(n => n < 0) || !row.values.some(n => n > 0))) return;
      data.push({ name: row.name, values: row.values });
    }
    if (kind === "columns") {
      return { kind, title, items: axis.map((label, i) => ({
        label, text: data.map(row => row.name + ": " + row.values[i] + (unit ?? "")).join("\n"),
      })) };
    }
    return { kind, title, labels: axis, series: data, unit };
  }
  switch (kind) {
    case "form":
      if (list(fields, 8) && fields.every(field) && labels(fields.map(f => f.label), 8)) return { kind, title, fields };
      return;
    case "metrics":
    case "timeline":
    case "columns":
    case "tabs":
    case "details":
    case "gallery": {
      if (!list(items, 12)) return;
      // Some timelines name the date field directly. Validate it as a label before display or copy.
      const entries = kind === "timeline" ? items.map(entry => {
        if (!record(entry) || entry.date === undefined) return entry;
        if (entry.label === undefined) return { ...entry, label: entry.date };
        if (entry.text === undefined) return { ...entry, label: entry.date, text: entry.label };
        return entry;
      }) : items;
      if (entries.every(item) && (kind !== "gallery" || entries.every(i => i.image))) return { kind, title, items: entries };
    }
  }
}

export function visualText(view: Visual) {
  if ("series" in view && view.series.length === 1 && view.series[0].name === view.title) {
    return [view.title, ...view.labels.map((label, i) => label + " " + view.series[0].values[i] + (view.unit ?? ""))].join("\n");
  }
  const lines = "series" in view
    ? view.series.map(row => row.name + " · " + view.labels.map((name, i) => name + " " + row.values[i] + (view.unit ?? "")).join(", "))
    : "items" in view ? view.items.map(i => i.label + " · " + i.text + (i.progress === undefined ? "" : " (" + i.progress + "%)"))
    : view.fields.map(f => f.label + (f.options ? " · " + f.options.join(", ") : ""));
  return [view.title, ...lines].join("\n");
}
