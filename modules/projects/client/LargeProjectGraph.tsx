import { SigmaContainer, useCamera, useSigma } from "@react-sigma/core";
import { UndirectedGraph } from "graphology";
import { useEffect, useMemo, useState } from "react";
import type { BranchLayout } from "./radial-layout";
import type { Settings } from "sigma/settings";
import { useT } from "@open-workspace/client-core/i18n";
import { Maximize, Minimize, RotateCcw, ZoomIn, ZoomOut } from "@open-workspace/client-core/ui/icons";
import type { ProjectRecord } from "@open-workspace/core/projects";
import type { Category, RelationKind, relations } from "./project-relations";

type Group = ReturnType<typeof relations>[number];
interface Props {
  groups: Group[];
  projects: ProjectRecord[];
  selected: Group;
  mode: "overview" | "focus" | "every";
  bundles: { from: Category; to: Category; count: number }[];
  lines: { i: number; j: number; inferred: boolean; kind: RelationKind }[];
  choose(key: string): void;
  fallback(): void;
  filter(category: Category | ""): void;
}

const colors: Record<Category, string> = {
  target: "#1662bd", milestone: "#bc7414", file: "#3578dc", person: "#008777", approval: "#c36b13", task: "#8563cf", chat: "#ce597d",
  booking: "#a75496", event: "#3989a8", link: "#627595", flow: "#648034",
};
const settings: Partial<Settings> = {
  labelSize: 13, labelFont: "system-ui, sans-serif", labelWeight: "500", labelColor: { color: "#203654" },
  labelGridCellSize: 160, labelDensity: 0.35, labelRenderedSizeThreshold: 10, hideLabelsOnMove: true,
  defaultDrawNodeLabel(context, node) {
    if (!node.label) return;
    context.save();
    context.font = "500 13px system-ui, sans-serif";
    const characters = Array.from(node.label);
    const label = characters.length > 24 ? characters.slice(0, 23).join("") + "…" : node.label;
    const width = context.measureText(label).width + 16;
    const limit = context.canvas.width / context.getTransform().a;
    const arm = node.key.startsWith("arm");
    const outward = node.key.startsWith("n") && node.x < limit / 2 && node.x > width + node.size + 5;
    const right = arm ? node.x - width / 2 : outward ? node.x - width - node.size - 5 : node.x + node.size + 5;
    const left = right + width > limit ? node.x - node.size - width - 5 : right;
    context.beginPath();
    context.roundRect(left, node.y - 12, width, 24, 8);
    context.fillStyle = "rgba(255, 255, 255, 0.96)";
    context.fill();
    context.fillStyle = arm ? node.color : "#203654";
    context.textBaseline = "middle";
    context.fillText(label, left + 8, node.y);
    context.restore();
  },
  minCameraRatio: 0.02, maxCameraRatio: 3, enableCameraRotation: false, stagePadding: 52,
  zIndex: true, allowInvalidContainer: true,
};

// Node keys are local to this projection. The actual selection remains the stable source key.
function network(groups: Group[], projects: ProjectRecord[], lines: Props["lines"], { positions: xy, arms }: BranchLayout, label: (category: Category) => string) {
  const graph = new UndirectedGraph();
  const radius = Math.max(1.3, Math.min(7, 70 / Math.sqrt(groups.length)));
  const single = projects.length === 1;
  if (single) arms.forEach(({ category, x, y, count }, index) => {
    const key = "arm" + index;
    const caption = arms.findIndex(a => a.category === category) === index ? label(category as Category) : "";
    graph.addNode(key, { x, y, category, label: caption, forceLabel: !!caption, color: colors[category as Category], size: Math.min(9, 4 + Math.log2(count)), zIndex: 1 });
  });
  projects.forEach((project, index) => {
    graph.addNode("root" + index, { x: projects.length === 1 ? 0 : (index ? 1 : -1) * 0.24, y: 0,
      size: 15, label: project.title, color: index ? "#075f5a" : "#0b4dba", forceLabel: true, zIndex: 3 });
  });
  if (single) arms.forEach(({ category }, index) => {
    graph.addEdge("root0", "arm" + index, { color: colors[category as Category], size: 1.5 });
  });
  // Mix opaque tints once per type. Thousands of translucent WebGL edges
  // otherwise saturate the pixels around a common parent.
  const edges = new Map<Category, string>();
  for (const arm of arms) {
    const category = arm.category as Category;
    const weight = groups.length > 500 ? 0.12 : 0.32;
    const tint = colors[category].replace(/[0-9a-f]{2}/gi, hex =>
      Math.round(245 * (1 - weight) + parseInt(hex, 16) * weight).toString(16));
    edges.set(category, tint);
  }
  groups.forEach(({ item, rows }, i) => {
    const key = "n" + i;
    graph.addNode(key, {
      x: xy[3 * i], y: xy[3 * i + 1], label: item.title, color: colors[item.category], size: radius, zIndex: 0,
    });
    if (single) {
      const color = edges.get(item.category)!;
      graph.addEdge("arm" + xy[3 * i + 2], key, { size: 0.5, color, base: color });
      return;
    }
    projects.forEach((project, j) => {
      if (rows.some(row => row.project.id === project.id)) {
        graph.addEdge("root" + j, key, { size: 0.5, color: j ? "#c5dcd9" : "#ceddf0" });
      }
    });
  });
  // Populate links before Sigma subscribes. Dropping a live edge invalidates
  // the whole index, so changing focus must only change the display reducer.
  // Sigma blends premultiplied colors. Fade dense links by source type and
  // keep selected paths opaque, even where many links cover the same pixel.
  const opacity = Math.min(1, Math.max(0.04, 240 / lines.length));
  const palette = new Map<Category, string>();
  for (const { i, j, inferred } of lines) {
    if (inferred) continue;
    const category = groups[i].item.category;
    if (!palette.has(category)) {
      const base = colors[category];
      const rgb = [1, 3, 5].map(offset => {
        const channel = parseInt(base.slice(offset, offset + 2), 16);
        return Math.round((channel * 0.36 + 255 * 0.64) * opacity);
      });
      palette.set(category, "rgba(" + rgb.join(",") + "," + opacity.toFixed(3) + ")");
    }
    graph.addEdge("n" + i, "n" + j, { cross: true, size: 1, color: palette.get(category) });
  }
  return graph;
}

function Controls({ groups, selected, choose, fallback, filter, lines, mode, bundles }: Props) {
  const sigma = useSigma();
  const camera = useCamera();
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const active = groups.indexOf(selected);
  const visible = useMemo(() => {
    if (mode === "every" || (mode === "overview" && !bundles.length)) return lines;
    return lines.filter(edge => edge.i === active || edge.j === active);
  }, [lines, bundles, active, mode]);
  useEffect(() => {
    const click = ({ node }: { node: string }) => {
      if (node.startsWith("arm")) {
        const first = sigma.getGraph().neighbors(node).find(id => id.startsWith("n"));
        if (first) filter(groups[Number(first.slice(1))].item.category);
      }
      if (node.startsWith("n")) choose(groups[Number(node.slice(1))].item.key);
    };
    const host = sigma.getContainer();
    const lost = () => fallback();
    host.addEventListener("webglcontextlost", lost, true);
    sigma.on("clickNode", click);
    const change = () => setExpanded(document.fullscreenElement === host.closest(".pg-layout"));
    document.addEventListener("fullscreenchange", change);
    return () => {
      sigma.off("clickNode", click);
      document.removeEventListener("fullscreenchange", change);
      host.removeEventListener("webglcontextlost", lost, true);
    };
  }, [sigma, groups, choose, fallback, filter]);
  useEffect(() => {
    const graph = sigma.getGraph();
    const key = "n" + groups.indexOf(selected);
    if (!graph.hasNode(key)) return;
    const near = new Set<string>();
    const hubs = new Map<string, string>();
    graph.forEachNode((id, attrs) => {
      if (id.startsWith("arm") && attrs.category && !hubs.has(attrs.category)) hubs.set(attrs.category, id);
    });
    const arcs = new Map<string, { from: string; to: string; count: number }>();
    for (const bundle of bundles) {
      const from = hubs.get(bundle.from), to = hubs.get(bundle.to);
      if (!from || !to || from === to) continue;
      const pair = [from, to].sort().join("/");
      const arc = arcs.get(pair) ?? { from, to, count: 0 };
      arc.count += bundle.count;
      arcs.set(pair, arc);
    }
    const labels = visible.filter(edge => edge.inferred || (focusCandidate(edge.i, edge.j) && mode === "focus"));
    function focusCandidate(i: number, j: number) { return key === "n" + i || key === "n" + j; }
    for (const { i, j } of visible) {
      if (key === "n" + i) near.add("n" + j);
      if (key === "n" + j) near.add("n" + i);
    }
    const focus = mode === "focus";
    const nodeReducer: NonNullable<Settings["nodeReducer"]> = (node, attrs) => {
      if (key === node) return { ...attrs, size: Math.max(8, attrs.size + 2), forceLabel: true, zIndex: 3 };
      if (!focus) return attrs;
      if (near.has(node)) return { ...attrs, size: Math.max(6, attrs.size), forceLabel: near.size <= 10, zIndex: 2 };
      return { ...attrs, color: "#d6e0eb", label: "", forceLabel: false, size: Math.min(4, attrs.size) };
    };
    const edgeReducer: NonNullable<Settings["edgeReducer"]> = (edge, attrs) => {
      const touches = graph.source(edge) === key || graph.target(edge) === key;
      if (attrs.cross) {
        if (touches) return { ...attrs, color: "#1d65cc", size: 2.3, zIndex: 2 };
        return { ...attrs, hidden: focus || bundles.length > 0, color: mode === "every" ? attrs.color : "#bacbd9" };
      }
      if (focus) return { ...attrs, color: "#e2e9ef", size: 0.5 };
      return touches ? { ...attrs, size: 2, color: "#3578dc", zIndex: 2 } : attrs;
    };
    // Dashed suggestions share Sigma's transform and never enter the factual graph.
    const draw = () => {
      if (!labels.length && !arcs.size) return;
      const ctx = sigma.getCanvases().edgeLabels?.getContext("2d");
      if (!ctx) return;
      ctx.save();
      // Bow totals away from the project root. Sigma keeps this canvas in
      // viewport coordinates on pan, zoom, resize and high-DPI displays.
      for (const { from, to, count } of arcs.values()) {
        const a = sigma.graphToViewport(graph.getNodeAttributes(from) as { x: number; y: number });
        const b = sigma.graphToViewport(graph.getNodeAttributes(to) as { x: number; y: number });
        const length = Math.hypot(a.x - b.x, a.y - b.y);
        if (length < 36) continue;
        const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
        const bend = Math.min(150, length * 1.42);
        const direction = (a.x - cx) * (cy - sigma.getDimensions().height / 2) - (a.y - cy) * (cx - sigma.getDimensions().width / 2);
        const offset = (direction > 0 ? -1 : 1) * bend / length;
        const dx = (a.y - b.y) * offset, dy = (b.x - a.x) * offset;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx + dx, cy + dy, b.x, b.y);
        ctx.lineWidth = Math.min(4, 1 + Math.log10(count));
        ctx.strokeStyle = "#4175ad";
        ctx.stroke();
      }
      ctx.setLineDash([5, 4]);
      for (const { i, j, inferred, kind } of labels) {
        const hit = key === "n" + i || key === "n" + j;
        if (!hit && mode !== "every") continue;
        const a = sigma.graphToViewport(graph.getNodeAttributes("n" + i) as { x: number; y: number });
        const b = sigma.graphToViewport(graph.getNodeAttributes("n" + j) as { x: number; y: number });
        if (inferred) {
          ctx.lineWidth = hit ? 2 : 1;
          ctx.strokeStyle = "#b16c1b";
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        if (focus && hit && near.size <= 6 && Math.hypot(a.x - b.x, a.y - b.y) > 110) {
          const label = t(`projects.graph.${kind}`);
          const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
          ctx.font = "500 12px system-ui";
          const width = ctx.measureText(label).width + 16;
          ctx.fillStyle = "#fff";
          ctx.beginPath();
          ctx.roundRect(x - width / 2, y - 11, width, 22, 7);
          ctx.fill();
          ctx.fillStyle = "#244679";
          ctx.textAlign = "center";
          ctx.fillText(label, x, y + 4);
        }
      }
      ctx.restore();
    };
    sigma.on("afterRender", draw);
    sigma.setSettings({ nodeReducer, edgeReducer });
    // The next selection replaces both reducers. Changing settings during
    // unmount would trigger a render after the parent released its WebGL programs.
    return () => { sigma.off("afterRender", draw); };
  }, [sigma, groups, selected, visible, bundles, mode, t]);
  return <div className="pg-camera">
    <button type="button" title={t("projects.graph.zoomIn")} onClick={() => camera.zoomIn()}><ZoomIn size={20}/></button>
    <button type="button" title={t("projects.graph.zoomOut")} onClick={() => camera.zoomOut()}><ZoomOut size={20}/></button>
    <button type="button" title={t("projects.graph.reset")} onClick={() => camera.reset()}><RotateCcw size={18}/></button>
    {document.fullscreenEnabled && <button type="button" title={t(expanded ? "projects.graph.collapse" : "projects.graph.expand")}
      onClick={() => {
        if (expanded) void document.exitFullscreen();
        else void sigma.getContainer().closest(".pg-layout")?.requestFullscreen().catch(() => undefined);
      }}>{expanded ? <Minimize size={18}/> : <Maximize size={18}/>}</button>}
  </div>;
}

export default function LargeProjectGraph(props: Props) {
  const { groups, projects, fallback, lines } = props;
  const t = useT();
  const [ready, setReady] = useState<{ groups: Group[]; lines: Props["lines"]; graph: UndirectedGraph }>();
  const kinds = useMemo(() => {
    const counts = new Map<Category, number>();
    for (const { item } of groups) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    return [...counts];
  }, [groups]);
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./graph-layout-worker.ts", import.meta.url), { type: "module" });
    } catch {
      fallback();
      return;
    }
    worker.onerror = () => fallback();
    worker.onmessage = ({ data }: MessageEvent<BranchLayout>) => {
      worker.terminate();
      setReady({ groups, lines, graph: network(groups, projects, lines, data, kind => t(`projects.graph.${kind}`)) });
    };
    worker.postMessage(groups.map(group => group.item.category));
    return () => worker.terminate();
  }, [groups, lines, projects, fallback, t]);
  return <div className="pg-large" data-connections={props.lines.length}>
    {ready?.groups === groups && ready.lines === lines
      ? <SigmaContainer graph={ready.graph} settings={settings}><Controls {...props}/></SigmaContainer>
      : <p role="status">{t("projects.graph.arrange")}</p>}
    <div className="pg-legend">{kinds.map(([kind, count]) =>
      <button type="button" key={kind} onClick={() => props.filter(kinds.length === 1 ? "" : kind)}>
        <i style={{ backgroundColor: colors[kind] }}/>{t(`projects.graph.${kind}`)} <b>{count}</b>
      </button>)}</div>
  </div>;
}
