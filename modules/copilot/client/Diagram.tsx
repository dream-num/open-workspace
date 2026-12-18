import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import dagre from "@dagrejs/dagre";
import { useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { diagramData } from "./diagram-data";

function layout(source: string) {
  const data = diagramData(source);
  if (!data) return;
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: data.direction, nodesep: 14, ranksep: 33, marginx: 10, marginy: 10 });
  for (const { id, label } of data.nodes) {
    const length = Array.from(label).reduce((sum, c) => sum + (c.charCodeAt(0) > 255 ? 14 : 8), 0);
    const width = Math.min(158, Math.max(72, length + 28));
    graph.setNode(id, { width, height: 20 + 19 * Math.ceil(length / (width - 24)) });
  }
  data.edges.forEach(({ from, to, label }, i) => graph.setEdge(from, to, { width: label.length * 14, height: label ? 18 : 0 }, String(i)));
  dagre.layout(graph);
  return { ...data, graph, ...graph.graph() };
}

export default function Diagram({ source, fallback }: { source: string; fallback: ReactNode }) {
  const t = useT();
  const arrowId = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [zoom, setZoom] = useState(false);
  const plot = useMemo(() => {
    try { return layout(source); }
    catch { return; }
  }, [source]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [plot]);
  if (!plot?.width || !plot.height) return fallback;
  const { graph, width, height, tree, nodes, edges } = plot;
  const title = t(tree ? "copilot.visual.map" : "copilot.visual.flow");
  return <Card className="cp-visual" data-kind="diagram">
    <div className="cp-view-head"><strong>{title}</strong>
      {available > 0 && width > available && <Button size="sm" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>{t(zoom ? "copilot.visual.fit" : "copilot.visual.actual")}</Button>}
    </div>
    <div ref={viewport} className="cp-graph" data-zoom={zoom} tabIndex={0} role="region" aria-label={title}>
      <svg width={width} height={height} viewBox={"0 0 " + width + " " + height} direction="ltr">
        <defs><marker id={arrowId} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0L8 4L0 8Z" fill="currentColor"/>
        </marker></defs>
        {edges.map(({ from, to, label }, i) => {
          const { points, x, y } = graph.edge(from, to, String(i));
          return <g key={i}>
            <polyline points={points.map(p => p.x + "," + p.y).join(" ")} markerEnd={tree ? undefined : "url(#" + arrowId + ")"} fill="none" stroke="currentColor" strokeWidth={1.5}/>
            {label && <text x={x} y={y} dominantBaseline="middle" textAnchor="middle" fill="currentColor">{label}</text>}
          </g>;
        })}
        {nodes.map(({ id, label, decision }, i) => {
          const node = graph.node(id);
          return <foreignObject key={id} x={node.x - node.width / 2} y={node.y - node.height / 2} width={node.width} height={node.height}>
            <div className="cp-node" dir="auto" data-accent={i === 0 || decision}>{label}</div>
          </foreignObject>;
        })}
      </svg>
    </div>
    <details className="cp-data"><summary>{t("copilot.visual.source")}</summary>{fallback}</details>
  </Card>;
}
