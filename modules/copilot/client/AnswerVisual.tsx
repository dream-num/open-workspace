import { useContext, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import type { AnswerForm, Chart, Collection, Item, Visual } from "@open-workspace/copilot-contracts";
import { AnswerImage, InsertReply } from "./Answer";

function ChartView({ chart }: { chart: Chart }) {
  const t = useT();
  const locale = useLocale();
  const [selected, select] = useState(0);
  const [focus, highlight] = useState<number>();
  const { labels, kind, series, unit } = chart;
  const { values } = series[selected];
  // Switching the highlighted line must not move the scale or hide a crossing.
  const domain = kind === "line" ? series.flatMap(row => row.values) : values;
  const low = Math.min(0, ...domain);
  const high = Math.max(0, ...domain);
  const range = high - low || 1;
  const total = values.reduce((a, b) => a + b, 0);
  const value = (n: number) => {
    const format = (n: number) => n.toLocaleString(locale, { maximumSignificantDigits: 16 });
    if (!unit) return format(n);
    if (/^[$\u00a3\u00a5\u20ac]/.test(unit)) return (n < 0 ? "-" : "") + unit[0] + format(Math.abs(n)) + unit.slice(1);
    const number = format(n);
    return number + (/^[a-zA-Z]/.test(unit) ? " " : "") + unit;
  };
  const tick = (n: number) => (n - low) * 100 / range;
  const x = (i: number) => 8 + (labels.length === 1 ? 142 : i * 284 / (labels.length - 1));
  const boundary = (i: number) => {
    if (i === 0) return 0;
    if (i === labels.length) return 300;
    return (x(i - 1) + x(i)) / 2;
  };
  const y = (n: number) => 118 - tick(n) * 1.1;
  const active = focus ?? (kind === "pie" ? values.indexOf(Math.max(...values)) : values.length - 1);
  const tone = (i: number) => "var(--cp-slice-" + i + ")";
  const point = (index: number) => labels[index] + " · " + series.map(row => row.name + " " + value(row.values[index])).join(", ");
  let angle = 0;
  const slices = kind === "pie" && values.map((n, i) => {
    const start = angle;
    angle += n * 360 / total;
    return tone(i) + " " + start + "deg " + angle + "deg";
  });

  return <>
    <div className="cp-view-head">
      <strong>{chart.title}</strong>
      {series.length > 1
        ? <SelectControl aria-label={t("copilot.visual.series")} value={selected} onChange={e => select(Number(e.target.value))}>
          {series.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
        </SelectControl>
        : series[0].name !== chart.title && <small>{series[0].name}</small>}
    </div>
    {kind === "line" && <div className="cp-plot">
      <div className="cp-readout">
        <span>{labels[active]}</span>
        {series.length === 1 ? <bdi>{value(values[active])}</bdi> : series.map((row, i) =>
          <span key={i} aria-current={selected === i}><i style={{ borderColor: tone(i) }}/>{row.name} <bdi>{value(row.values[active])}</bdi></span>)}
      </div>
      <div className="cp-plot-area">
        <div className="cp-scale"><bdi>{value(high)}</bdi><bdi>{value(low)}</bdi></div>
        <svg viewBox="0 0 300 126" role="img" aria-label={chart.title} direction="ltr">
        {[8, 35.5, 63, 90.5, 118].map(p => <path key={p} d={"M8 " + p + "h284"} stroke="var(--ow-color-outline-variant)" strokeWidth=".6"/>)}
        <path d={"M8 " + y(0) + "h284"} stroke="var(--ow-color-outline)"/>
        {series.map((row, j) => <g key={j} color={tone(j)}>
          <polyline fill="none" stroke="currentColor" strokeWidth={j === selected ? 2.5 : 2} strokeLinejoin="round"
            strokeDasharray={j === selected ? undefined : "5 3"} points={row.values.map((n, i) => x(i) + "," + y(n)).join(" ")}/>
          {row.values.map((n, i) => <circle key={i} cx={x(i)} cy={y(n)} r={active === i ? 4 : 2.5}
            fill="currentColor" stroke="var(--ow-color-surface)" strokeWidth="1.25"/>)}
        </g>)}
        {labels.map((_, i) => <rect key={i} onPointerEnter={() => highlight(i)} onClick={() => highlight(i)}
          x={boundary(i)} width={boundary(i + 1) - boundary(i)} height="126" fill="transparent"><title>{point(i)}</title></rect>)}
        </svg>
      </div>
      <div className="cp-axis" dir="ltr"><bdi>{labels[0]}</bdi>{labels.length > 1 && <bdi>{labels.at(-1)}</bdi>}</div>
    </div>}
    {kind === "line" && <input className="cp-scrub" type="range" aria-label={t("copilot.visual.point")} aria-valuetext={point(active)}
      min={0} max={values.length - 1} value={active} onChange={e => highlight(e.target.valueAsNumber)}/>}
    {kind === "bar" && <div className="cp-bars">
      {values.map((n, i) => <div key={i}>
        <span>{labels[i]}</span><bdi>{value(n)}</bdi>
        <div className="cp-track" dir="ltr">
          <span style={{ left: Math.min(tick(0), tick(n)) + "%", width: Math.abs(n) * 100 / range + "%" }} data-negative={n < 0}/>
          {low < 0 && high > 0 && <i style={{ left: tick(0) + "%" }}/>}
        </div>
      </div>)}
    </div>}
    {slices && <div className="cp-pie">
      <div className="cp-wheel" style={{ background: "conic-gradient(" + slices.join(",") + ")" }}>
        <div><bdi>{(values[active] / total).toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 })}</bdi></div>
      </div>
      <div>{labels.map((label, i) => <button type="button" key={i} aria-pressed={i === active} onClick={() => highlight(i)} onPointerEnter={() => highlight(i)}>
        <i style={{ background: tone(i) }}/><span>{label}</span><bdi>{value(values[i])}</bdi>
      </button>)}</div>
    </div>}
    <details className="cp-data">
      <summary>{t("copilot.visual.data")}</summary>
      <div className="cp-answer-table" tabIndex={0}>
        <table><thead><tr><th>{t("copilot.visual.category")}</th>{series.map((s, i) => <th key={i}>{s.name}</th>)}</tr></thead>
          <tbody>{labels.map((label, i) => <tr key={i}><th scope="row">{label}</th>{series.map((s, j) => <td key={j}>{value(s.values[i])}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </details>
  </>;
}

function ItemContent({ item }: { item: Item }) {
  return <>
    {item.image && <AnswerImage src={item.image} alt={item.label}/>}
    <span dir="auto">{item.text.split(/(\*\*[^*\n]+\*\*)/g).map((part, i) =>
      i % 2 ? <strong key={i}>{part.slice(2, -2)}</strong> : part)}</span>
    {item.progress !== undefined && <div className="cp-progress"><progress aria-label={item.label} max={100} value={item.progress}/><bdi>{item.progress}%</bdi></div>}
  </>;
}

function CollectionView({ view }: { view: Collection }) {
  const [selected, select] = useState(0);
  return <>
    {(view.kind !== "details" || view.items[0].label !== view.title) && <strong dir="auto">{view.title}</strong>}
    {view.kind === "tabs" ? <>
      <div role="group" className="cp-switches" aria-label={view.title}>
        {view.items.map((item, i) => <Button size="sm" variant={i === selected ? "tonal" : "text"} key={i}
          aria-pressed={selected === i} onClick={() => select(i)}>{item.label}</Button>)}
      </div>
      <div className="cp-item" aria-live="polite"><ItemContent item={view.items[selected]}/></div>
    </> : <div className={"cp-items cp-items-" + view.kind}>
      {view.items.map((item, i) => view.kind === "details"
        ? <details key={i}><summary>{item.label}</summary><div className="cp-item"><ItemContent item={item}/></div></details>
        : <div key={i} className="cp-item"><strong dir="auto">{item.label}</strong><ItemContent item={item}/></div>)}
    </div>}
  </>;
}

function FormView({ view }: { view: AnswerForm }) {
  const t = useT();
  const insert = useContext(InsertReply);
  const [values, update] = useState(view.fields.map(() => ""));
  const set = (index: number, value: string) => update(previous => previous.map((v, i) => i === index ? value : v));
  return <>
    <strong>{view.title}</strong>
    <div className="cp-fields">
      {view.fields.map((field, i) => field.type === "select"
        ? <label key={i}>{field.label}<SelectControl value={values[i]} onChange={e => set(i, e.target.value)}>
          <option value="">{t("copilot.visual.choose")}</option>
          {field.options?.map(v => <option key={v}>{v}</option>)}
        </SelectControl></label>
        : <TextField key={i} type={field.type} label={field.label} value={values[i]} autoComplete="off" maxLength={300} onChange={e => set(i, e.target.value)}/>)}
    </div>
    <small>{t("copilot.visual.local")}</small>
    <Button variant="filled" disabled={!insert || values.some(v => !v.trim())}
      onClick={() => insert?.(view.fields.map((f, i) => f.label + ": " + values[i]).join("\n"))}>{t("copilot.visual.insert")}</Button>
  </>;
}

export default function AnswerVisual({ view }: { view: Visual }) {
  return <Card className="cp-visual" data-kind={view.kind}>
    {"series" in view ? <ChartView chart={view}/> : "items" in view ? <CollectionView view={view}/> : <FormView view={view}/>}
  </Card>;
}
