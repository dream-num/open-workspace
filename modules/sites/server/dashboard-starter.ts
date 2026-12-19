import { dashboardScript, MOST_PAGE_RECORDS, sampleRows, type Dashboard } from "@open-workspace/sites-contracts";
import type english from "./starter-words.ts";

export function dashboardHome(id: Dashboard, w: typeof english.dashboard, sampleOnly = false) {
  const growth = id === "growth";
  const body = `<main class="${id}">
  <header><strong><i></i>${w.title}</strong><span id="source" role="status">${w.loading}</span><button id="refresh">${w.refresh} ↻</button></header>
  <section class="title"><h1>${w[id]}</h1>
    <div class="filters"><select id="channel" aria-label="${w.channel}"><option value="">${w.all}</option></select>
    <select id="period" aria-label="${w.period}"><option value="all">${w.allTime}</option><option value="recent">${w.recent}</option></select></div>
  </section>
  <div id="report"></div>
</main>
<script src="${dashboardScript(id)}"></script>`;
  const config = { id, w, sample: sampleRows(id), pageSize: MOST_PAGE_RECORDS };
  const content = `(() => {\nconst config = ${JSON.stringify(config)};\n${script}${sampleOnly ? sampleScript : bindingScript}\n})();`;
  return { body, css, assets: [{ path: dashboardScript(id), content }] };
}

// The script stays with the draft. Only the bridge may read the sheet, as the visitor.
const script = String.raw`
const { id, w, sample, pageSize } = config;
const growth = id === "growth";
const metrics = growth ? w.growthMetrics : w.revenueMetrics;
const source = document.getElementById("source");
const report = document.getElementById("report");
const channel = document.getElementById("channel");
const period = document.getElementById("period");
const locale = document.documentElement.lang;
const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 0 });
const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
const amount = value => growth ? number.format(value) : money.format(value);
const ratio = (a, b) => b ? percent.format(a / b) : "—";
const element = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};

function group(rows, index) {
  const groups = new Map();
  for (const row of rows) {
    const key = row[index];
    const entry = groups.get(key) || { key, first: 0, second: 0 };
    entry.first += row[2];
    entry.second += row[3];
    groups.set(key, entry);
  }
  return [...groups.values()];
}

function draw(parent, tag, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  parent.append(node);
  return node;
}

// Use horizontal tangents at extrema so the curve never suggests values outside a pair of observations.
function curve(values, x, y) {
  const positions = values.map(y);
  const slopes = positions.map((point, i) => {
    const left = point - positions[i - 1];
    const right = positions[i + 1] - point;
    return left * right > 0 ? 2 * left * right / (left + right) : 0;
  });
  let path = "M" + x(0) + " " + positions[0];
  for (let i = 1; i < values.length; i++) {
    const third = (x(i) - x(i - 1)) / 3;
    path += " C" + [x(i - 1) + third, positions[i - 1] + slopes[i - 1] / 3,
      x(i) - third, positions[i] - slopes[i] / 3, x(i), positions[i]].join(" ");
  }
  return path;
}

function sparkline(card, series, index) {
  if (series.length < 2) return;
  let sum = 0;
  const values = series.map(({ first, second }, i) => {
    sum += first;
    return [first, second, first ? second / first : undefined, sum / (i + 1)][index];
  });
  if (values.includes(undefined)) return;
  const min = values.reduce((a, b) => Math.min(a, b));
  const span = values.reduce((a, b) => Math.max(a, b)) - min;
  const svg = draw(card, "svg", { viewBox: "0 0 140 36", "aria-hidden": "true" });
  const x = i => 2 + 136 * i / (values.length - 1);
  const y = n => span ? 32 - 27 * (n - min) / span : 18;
  const path = curve(values, x, y);
  draw(svg, "path", { d: path + " L138 36 H2 Z", opacity: .1, fill: "currentColor" });
  draw(svg, "path", { d: path, fill: "none", stroke: "currentColor", "stroke-width": 2.5 });
}

function plot(series) {
  const box = element("section", undefined, "plot");
  const title = element("h2", growth ? w.growthChart : w.revenueChart);
  box.append(title);
  const legend = element("div", undefined, "legend");
  for (const label of growth ? metrics.slice(0, 2) : [metrics[0] + " · " + w.currency]) {
    legend.append(element("span", label));
  }
  const readout = element("output");
  legend.append(readout);
  const area = element("div", undefined, "area");
  const ticks = element("div", undefined, "ticks");
  area.append(ticks);
  box.append(legend, area);
  const svg = draw(area, "svg", { viewBox: "0 0 840 276", preserveAspectRatio: "none", "aria-hidden": "true" });
  const values = series.map(row => growth ? row.first : row.first - row.second);
  const secondary = series.map(row => row.second);
  let low = 0, high = 1;
  for (const value of growth ? values.concat(secondary) : values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const tick = (high - low) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(tick));
  const interval = Math.ceil(tick / magnitude) * magnitude;
  high = Math.ceil(high / interval) * interval;
  low = Math.floor(low / interval) * interval;
  const y = value => 256 - (value - low) / (high - low) * 230;
  const step = 840 / values.length;
  const x = i => step * (i + 0.5);
  const scale = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 2 });
  for (let i = 0; i <= Math.round((high - low) / interval); i++) {
    const value = low + i * interval;
    const pos = y(value);
    const label = element("span", scale.format(value));
    label.style.top = pos * 100 / 276 + "%";
    ticks.append(label);
    draw(svg, "line", { x1: 0, x2: 840, y1: pos, y2: pos, stroke: "var(--line)", "stroke-dasharray": "4 5" });
  }
  const markers = [];
  if (growth) {
    const defs = draw(svg, "defs", {});
    for (const [key, points] of [values, secondary].entries()) {
      const color = key ? "var(--second)" : "var(--accent)";
      const fill = draw(defs, "linearGradient", { id: "series" + key, x1: 0, x2: 0, y1: 0, y2: 1 });
      draw(fill, "stop", { offset: "0%", "stop-color": color, "stop-opacity": 0.52 });
      draw(fill, "stop", { offset: "100%", "stop-color": color, "stop-opacity": 0.01 });
      const path = curve(points, x, y);
      draw(svg, "path", { d: path + " L" + x(points.length - 1) + " 256 L" + x(0) + " 256 Z", fill: "url(#series" + key + ")" });
      draw(svg, "path", { d: path, fill: "none", stroke: color, "stroke-width": 3.4, "stroke-linejoin": "round" });
      markers.push(draw(svg, "circle", { r: 6, fill: "var(--panel)", stroke: color, "stroke-width": 3 }));
    }
  } else {
    const width = Math.min(62, step * 0.68);
    values.forEach((value, i) => {
      draw(svg, "rect", { x: x(i) - width / 2, y: Math.min(y(value), y(0)), width, height: Math.abs(y(0) - y(value)), rx: Math.min(7, width / 5), fill: value < 0 ? "var(--second)" : "var(--accent)" });
    });
    draw(svg, "line", { x1: 0, x2: 840, y1: y(0), y2: y(0), stroke: "var(--muted)" });
  }
  const cursor = draw(svg, "line", { y1: 14, y2: 258, stroke: "var(--ink)", "stroke-dasharray": "4 5", opacity: .65 });
  const select = index => {
    const row = series[index];
    cursor.setAttribute("x1", x(index));
    cursor.setAttribute("x2", x(index));
    markers.forEach((marker, i) => {
      marker.setAttribute("cx", x(index));
      marker.setAttribute("cy", y(i ? row.second : row.first));
    });
    readout.textContent = row.key + "     " + amount(values[index]) + (growth ? "   /   " + amount(row.second) : "");
    scrub.setAttribute("aria-valuetext", readout.textContent);
  };
  const scrub = element("input");
  scrub.type = "range";
  scrub.min = 0;
  scrub.max = series.length - 1;
  scrub.value = scrub.max;
  scrub.setAttribute("aria-label", w.period);
  scrub.oninput = () => select(Number(scrub.value));
  svg.onpointerdown = svg.onpointermove = event => {
    const bounds = svg.getBoundingClientRect();
    scrub.value = Math.floor((event.clientX - bounds.left) / bounds.width * series.length);
    select(Number(scrub.value));
  };
  select(series.length - 1);
  const axis = element("div", undefined, "axis");
  const steps = Math.min(series.length, 5);
  for (let i = 0; i < steps; i++) {
    const row = series[Math.round(i * (series.length - 1) / Math.max(1, steps - 1))];
    axis.append(element("span", row.key));
  }
  area.append(scrub);
  box.append(axis);
  return box;
}

let data = [];
function render() {
  report.replaceChildren();
  if (!data.length) return;
  const filtered = channel.value ? data.filter(row => row[1] === channel.value) : data;
  const sorted = group(filtered, 0).sort((a, b) => a.key.localeCompare(b.key, locale, { numeric: true }));
  const series = period.value === "all" ? sorted : sorted.slice(Math.floor(sorted.length / 2));
  const visible = new Set(series.map(row => row.key));
  const channels = group(filtered.filter(row => visible.has(row[0])), 1).sort((a, b) => b.first - a.first);
  const first = series.reduce((sum, row) => sum + row.first, 0);
  const second = series.reduce((sum, row) => sum + row.second, 0);
  const totals = growth ? [amount(first), amount(second), ratio(second, first), amount(first / series.length)]
    : [amount(first - second), amount(first), amount(second), ratio(second, first)];
  const cards = element("section", undefined, "metrics");
  metrics.forEach((label, index) => {
    const card = element("div");
    card.append(element("span", label), element("strong", totals[index]));
    if (growth) sparkline(card, series, index);
    cards.append(card);
  });
  const mix = element("section", undefined, "mix");
  mix.append(element("h2", w.mix));
  const ring = element("div", undefined, "ring");
  const center = element("div");
  center.append(element("small", growth ? metrics[0] : metrics[1]), element("strong", amount(first)));
  ring.append(center);
  mix.append(ring);
  const segments = [];
  let offset = 0;
  channels.forEach((row, i) => {
    const share = first ? 100 * row.first / first : 0;
    const color = "var(--c" + (i % 6) + ")";
    if (share > 0) segments.push(color + " " + offset + "% " + (offset + share) + "%");
    offset += share;
    const line = element("div", undefined, "pair");
    const marker = element("i");
    marker.style.background = color;
    line.append(marker, element("span", row.key), element("small", amount(row.first)), element("strong", ratio(row.first, first)));
    mix.append(line);
  });
  if (segments.length) {
    const gradient = growth ? "conic-gradient(" : "linear-gradient(90deg,";
    ring.style.background = gradient + segments.join(",") + ")";
  }
  const table = element("table");
  const head = table.createTHead().insertRow();
  const labels = [w.period, ...metrics.slice(0, 3)];
  for (const label of labels) head.append(element("th", label));
  const body = table.createTBody();
  for (const item of series.slice().reverse()) {
    const row = body.insertRow();
    const cells = growth ? [item.key, amount(item.first), amount(item.second), ratio(item.second, item.first)]
      : [item.key, amount(item.first - item.second), amount(item.first), amount(item.second)];
    for (const value of cells) row.insertCell().textContent = value;
  }
  const details = element("section", undefined, "details");
  details.append(element("h2", w.details), table);
  report.append(cards, plot(series), mix, details);
}

let generation = 0;
let bound = false;
function clear(message) {
  generation++;
  data = [];
  channel.replaceChildren(new Option(w.all, ""));
  channel.disabled = period.disabled = true;
  report.replaceChildren();
  source.textContent = message;
  source.removeAttribute("data-live");
}

function show(rows, linked) {
  if (!rows.length) return clear(w.empty);
  for (const row of rows) {
    if (row.length !== 4 || row.slice(0, 2).some(value => !String(value ?? "").trim())
      || row.slice(2).some(value => !Number.isFinite(value) || value < 0)) return clear(w.invalid);
    const label = String(row[0]).trim();
    const date = growth || label.length !== 7 ? label : label + "-01";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date) return clear(w.invalid);
    row[0] = growth ? date : date.slice(0, 7);
    row[1] = String(row[1]).trim();
  }
  data = rows;
  const selected = channel.value;
  channel.replaceChildren(new Option(w.all, ""));
  const keys = new Set(data.map(row => row[1]));
  for (const key of keys) channel.add(new Option(key, key));
  if (keys.has(selected)) channel.value = selected;
  channel.disabled = period.disabled = false;
  source.textContent = linked ? w.live : w.sample;
  source.dataset.live = String(linked);
  render();
}

`;
const sampleScript = `channel.onchange = period.onchange = render;
document.getElementById("refresh").hidden = true;
show(sample, false);`;
const bindingScript = String.raw`const api = window.workspace?.bindings;
async function refresh() {
  if (!api) return clear(w.unavailable);
  const request = ++generation;
  try {
    const bindings = await api.list();
    if (generation !== request) return;
    bound = bindings.some(item => item.name === id);
    if (!bound) return show(sample, false);
    const rows = [];
    let total;
    for (let page = 1; ; page++) {
      const result = await api.query(id, { page, pageSize });
      if (generation !== request) return;
      if (total !== undefined && total !== result.total) return clear(w.unavailable);
      total = result.total;
      for (const record of result.records) rows.push(result.fields.map(field => record[field.header]));
      if (rows.length === total) break;
      if (!result.records.length || rows.length > total) return clear(w.unavailable);
    }
    show(rows, true);
  } catch {
    if (generation === request) clear(w.unavailable);
  }
}
channel.onchange = period.onchange = render;
document.getElementById("refresh").onclick = refresh;
api?.watch(id, notice => {
  if (notice.type === "access" && !notice.access?.read) clear(w.unavailable);
  else refresh();
});
document.addEventListener("visibilitychange", () => {
  if (bound && !document.hidden) refresh();
});
refresh();
`;

const css = `* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 "Helvetica Neue", Arial, sans-serif; font-variant-numeric: tabular-nums; }
main { min-height: 100svh; padding: 0 5vw 5vw; color: var(--ink); background: var(--canvas); }
.growth { --ink: #eef3ff; --canvas: radial-gradient(ellipse at 80% 0, #182749, transparent 48%), #080d19; --panel: #10192b; --line: #2b3951; --muted: #a1b2ce; --accent: #829dff; --second: #45ebcf; --highlight: #162e52; }
.revenue { --ink: #242322; --canvas: #f5f3ed; --panel: #fffefa; --line: #dfdcd3; --muted: #65645f; --accent: #ff642f; --second: #44291f; --highlight: #ffdbad; }
header, .title, .filters, .axis, .pair, .legend { display: flex; gap: 1rem; align-items: center; justify-content: space-between; flex-wrap: wrap; }
header { padding: 1.1rem 0; border-bottom: 1px solid var(--line); }
header strong { margin-right: auto; font-size: 1.12rem; }
header i { display: inline-block; width: 1em; height: 1em; background: var(--accent); border-radius: 50% 0; margin-right: .7rem; vertical-align: middle; }
#source { font-size: .86rem; }
#source::before, .legend span::before { content: ""; display: inline-block; width: .55rem; height: .55rem; border-radius: 100%; background: var(--accent); margin-right: .42rem; }
#source[data-live=true]::before { background: #20bf8a; }
select, button { font: inherit; font-size: .9rem; padding: .62rem .9rem; border: 1px solid var(--line); background: var(--panel); color: inherit; border-radius: 8px; cursor: pointer; max-width: 100%; }
select:focus-visible, button:hover { border-color: var(--accent); }
.title { padding: 2.1rem 0 1.6rem; }
h1, h2 { margin: 0; line-height: 1.15; font-weight: 550; letter-spacing: -.04em; }
h1 { font-size: clamp(2rem, 4vw, 4rem); }
.revenue h1 { font-family: Georgia, serif; font-weight: 400; }
h2 { font-size: 1.25rem; margin-bottom: .65rem; }
#report { display: grid; grid-template-columns: minmax(0, 2.5fr) minmax(240px, 1fr); gap: 1rem; }
#report > section:not(.metrics), .metrics div { background: var(--panel); padding: clamp(1rem, 2vw, 2rem); border: 1px solid var(--line); border-radius: 18px; min-width: 0; }
.metrics, .details { grid-column: 1 / -1; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1rem; }
.metrics div:first-child { background: linear-gradient(115deg,var(--highlight),var(--panel)); border-color: var(--accent); }
.metrics span, .axis, small, .legend, th { font-size: .88rem; color: var(--muted); }
.metrics strong { display: block; font-weight: 500; margin-top: .55rem; font-size: clamp(1.4rem, 2.8vw, 3.2rem); letter-spacing: -.045em; line-height: 1.12; overflow-wrap: anywhere; }
.legend { justify-content: start; }
.legend span + span::before { background: var(--second); }
.growth { --c0: #86a7ff; --c1: #3de5cc; --c2: #c499ff; --c3: #fdb884; --c4: #eb87ba; --c5: #d4e27d; }
.growth header i { background: linear-gradient(135deg, var(--c1), var(--accent)); box-shadow: .36rem .36rem 0 #607beb80; }
.growth .metrics div { position: relative; overflow: hidden; padding-bottom: 2.6rem; }
.metrics svg { position: absolute; right: .8rem; bottom: .65rem; height: 2rem; color: var(--c0); max-width: 45%; }
.metrics div:nth-child(2) svg { color: var(--c1); }
.metrics div:nth-child(3) svg { color: var(--c2); }
.metrics div:last-child svg { color: var(--c3); }
.area { position: relative; padding-left: 3rem; }
.area svg { width: 100%; height: clamp(180px, 19vw, 320px); display: block; cursor: crosshair; }
.ticks { position: absolute; inset: 0 auto 0 0; color: var(--muted); font-size: .76rem; }
.ticks span { white-space: nowrap; position: absolute; transform: translateY(-50%); }
input[type=range] { position: absolute; width: 1px; height: 1px; opacity: 0; bottom: 0; left: 0; }
.area:focus-within { outline: 2px solid var(--accent); outline-offset: 3px; }
.axis { padding-left: 3rem; gap: .5rem; font-size: .78rem; }
output { color: var(--ink); white-space: pre-wrap; margin-left: auto; font-weight: 500; }
.ring { width: clamp(132px, 13vw, 196px); aspect-ratio: 1; margin: 1.4rem auto; border-radius: 50%; background: var(--line); display: grid; place-items: center; }
.ring div { border-radius: 50%; width: 79%; aspect-ratio: 1; background: var(--panel); display: grid; place-content: center; text-align: center; }
.ring strong { font-size: clamp(1.15rem, 1.65vw, 2rem); letter-spacing: -.045em; font-weight: 500; overflow-wrap: anywhere; }
.pair { display: grid; grid-template-columns: auto 1fr auto auto; gap: .65rem; padding: .8rem 0; border-bottom: 1px solid var(--line); }
.pair i { width: .67rem; aspect-ratio: 1; border-radius: 50%; }
.pair strong { text-align: right; min-width: 3.2em; font-weight: 500; }
.pair span, .axis { overflow-wrap: anywhere; }
.mix { max-height: 495px; overflow: auto; }
.details { overflow: auto; max-height: 27rem; }
.revenue { --c0: #fc6426; --c1: #57372a; --c2: #ffbd70; --c3: #a15142; --c4: #a29f90; --c5: #ff906f; }
.revenue header i { border-radius: 50%; box-shadow: 0 -.35em 0 -.18em var(--highlight); }
.revenue #report { grid-template-columns: minmax(270px, 1fr) minmax(0, 2.2fr); }
.revenue #report > section, .revenue #report .metrics div { border-radius: 5px; }
.revenue .metrics { display: flex; flex-direction: column; grid-column: 1; gap: 0; background: var(--panel); border: 1px solid var(--line); }
.revenue #report .metrics div { border: none; border-bottom: 1px solid var(--line); padding: 1.2rem 1.6rem; flex: 1; }
.revenue .metrics div:first-child { background: linear-gradient(135deg, #ffce92, #ff762b); padding: 2rem 1.6rem; flex: 1.6; }
.revenue .metrics div:first-child span { color: #452609; }
.revenue .metrics div:first-child strong { font: 400 clamp(2.5rem, 4vw, 5rem)/1.08 Georgia, serif; letter-spacing: -.065em; }
.revenue .metrics div:not(:first-child) { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
.revenue .metrics div:not(:first-child) strong { font-size: clamp(1.2rem, 1.8vw, 1.95rem); margin: 0; }
.revenue .details { grid-column: auto; }
.revenue .ring { height: 1rem; width: 100%; border-radius: .2rem; }
.revenue .ring div { display: none; }
table { border-collapse: collapse; width: 100%; white-space: nowrap; }
th, td { text-align: right; border-bottom: 1px solid var(--line); padding: .75rem; font-weight: 400; }
tr > :first-child { text-align: left; padding-left: 0; }
th { background: var(--panel); position: sticky; top: 0; }
@media (max-width: 980px) {
  #report, .revenue #report { grid-template-columns: minmax(0, 1fr); }
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .6rem; }
  header, .filters { gap: .55rem; }
  .title { padding: 1.45rem 0; }
  .revenue #report .metrics div { padding-block: .7rem; }
}
@media (max-width: 620px) {
  .legend { gap: .4rem .9rem; }
  output { width: 100%; }
  .axis span:not(:first-child, :last-child) { display: none; }
  .metrics svg { max-width: 75%; }
}
`;
