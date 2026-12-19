import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { OntologyGraphEdge, OntologyGraphNode, OntologyGraphView } from "@open-workspace/core/knowledge";

/*
 * Interactive Ontology Graph View for Admin › Apps › Knowledge (BP54, D.5; docs/ui/ontology-graph.md).
 *
 * Pure React + SVG layered swimlane layout (no third-party graph library):
 * - Columns grouped by source: Core, each installed Module, and Organization (`org.`).
 * - Source filter and published version selector backed by `knowledge.ontology.graph`.
 * - Draft `org.` mappings and "Suggest recurring topics as types" suggestions render visibly as
 *   dashed draft nodes with draft badges.
 * - Clicking any node or edge selects it and opens/focuses the existing draft/preview/publish/rollback
 *   editor in `OntologyMappings`.
 */

const NODE_W = 196;
const NODE_H = 68;
const COL_GAP = 144;
const ROW_GAP = 24;
const LANE_PAD_X = 16;
const LANE_PAD_TOP = 44;
const LANE_PAD_BOTTOM = 20;
const CANVAS_PAD = 24;

interface PositionedNode {
  node: OntologyGraphNode;
  x: number;
  y: number;
  w: number;
  h: number;
  colIndex: number;
}

interface LaneBox {
  id: string;
  label: string;
  kind: "core" | "module" | "organization";
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OntologyGraphProps {
  workspace: string;
  revision: number;
  selectedId: string;
  onSelectTerm(id: string): void;
  onOpenMapping(termId: string, kind: "type" | "relation", createFromSource?: string): void;
  onDraftCreated(revision: number): void;
}

export default function OntologyGraph({
  workspace,
  revision,
  selectedId,
  onSelectTerm,
  onOpenMapping,
  onDraftCreated,
}: OntologyGraphProps) {
  const t = useT();
  const locale = useLocale();
  const [graph, setGraph] = useState<OntologyGraphView>();
  const [sourceFilter, setSourceFilter] = useState("");
  const [versionFilter, setVersionFilter] = useState<number | undefined>();
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string>("");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [failure, setFailure] = useState("");
  const [busyTopic, setBusyTopic] = useState("");
  const dragRef = useRef<{ active: boolean; startX: number; startY: number; origX: number; origY: number }>({
    active: false, startX: 0, startY: 0, origX: 0, origY: 0,
  });

  useEffect(() => {
    let current = true;
    void callCapability<OntologyGraphView>("knowledge.ontology.graph", {
      ...(versionFilter !== undefined ? { version: versionFilter } : {}),
      ...(sourceFilter ? { source: sourceFilter } : {}),
      includeDrafts: versionFilter === undefined,
      includeSuggestions: versionFilter === undefined,
    }).then((value) => {
      if (current) { setGraph(value); setFailure(""); }
    }, (error) => {
      if (current) setFailure(errorText(error));
    });
    return () => { current = false; };
  }, [workspace, revision, sourceFilter, versionFilter]);

  const layout = useMemo(() => {
    if (!graph) return { lanes: [] as LaneBox[], nodes: new Map<string, PositionedNode>(), width: 800, height: 360 };
    // Group order: core first, then alphabetical modules, then organization (org.) last.
    const orderedSources = [...graph.sources]
      .filter((s) => !sourceFilter || s.id === sourceFilter)
      .sort((a, b) => {
        const rank = (k: string) => k === "core" ? 0 : k === "organization" ? 2 : 1;
        return rank(a.kind) - rank(b.kind) || a.label.localeCompare(b.label);
      });

    const groups = orderedSources.map((src) => ({
      src,
      items: graph.nodes.filter((n) => n.sourceGroup === src.id),
    })).filter((g) => g.items.length > 0);

    const maxRows = Math.max(1, ...groups.map((g) => g.items.length));
    const laneHeight = LANE_PAD_TOP + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP + LANE_PAD_BOTTOM;
    const laneWidth = NODE_W + LANE_PAD_X * 2;

    const lanes: LaneBox[] = [];
    const nodes = new Map<string, PositionedNode>();

    groups.forEach((group, colIndex) => {
      const lx = CANVAS_PAD + colIndex * (laneWidth + COL_GAP);
      const ly = CANVAS_PAD;
      const localizedLabel = group.src.kind === "organization"
        ? t("admin.ontology.graph.sourceOrg")
        : pickLocalized(group.src.display?.name ?? group.src.label, group.src.display?.translations, locale, `admin.module.${group.src.id}`);
      lanes.push({ id: group.src.id, label: localizedLabel, kind: group.src.kind, x: lx, y: ly, w: laneWidth, h: laneHeight });

      group.items.forEach((node, rowIndex) => {
        const nx = lx + LANE_PAD_X;
        const ny = ly + LANE_PAD_TOP + rowIndex * (NODE_H + ROW_GAP);
        nodes.set(node.id, { node, x: nx, y: ny, w: NODE_W, h: NODE_H, colIndex });
      });
    });

    const width = Math.max(720, CANVAS_PAD * 2 + groups.length * laneWidth + Math.max(0, groups.length - 1) * COL_GAP);
    const height = Math.max(320, CANVAS_PAD * 2 + laneHeight);
    return { lanes, nodes, width, height };
  }, [graph, sourceFilter, locale, t]);

  const selectedEdge = graph?.edges.find((e) => e.id === selectedId && e.edgeKey === selectedEdgeKey);
  const selectedNode = selectedEdge ? undefined : layout.nodes.get(selectedId)?.node;
  const connections = selectedNode ? graph?.edges.filter(edge => edge.from === selectedId || edge.to === selectedId) ?? [] : [];

  function handlePointerDown(event: ReactPointerEvent<SVGSVGElement>) {
    if ((event.target as HTMLElement).closest("[data-graph-interactive='true']")) return;
    dragRef.current = { active: true, startX: event.clientX, startY: event.clientY, origX: pan.x, origY: pan.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function handlePointerMove(event: ReactPointerEvent<SVGSVGElement>) {
    if (!dragRef.current.active) return;
    setPan({
      x: dragRef.current.origX + (event.clientX - dragRef.current.startX),
      y: dragRef.current.origY + (event.clientY - dragRef.current.startY),
    });
  }
  function handlePointerUp(event: ReactPointerEvent<SVGSVGElement>) {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
  }

  function clickNode(node: OntologyGraphNode) {
    setSelectedEdgeKey("");
    onSelectTerm(node.id);
    if (node.editable && node.status !== "suggested") {
      onOpenMapping(node.id, "type");
    }
  }

  function clickEdge(edge: OntologyGraphEdge) {
    setSelectedEdgeKey(edge.edgeKey);
    onSelectTerm(edge.id);
    if (edge.editable) {
      onOpenMapping(edge.id, edge.mapping?.kind ?? "relation");
    }
  }

  async function promoteSuggestion(node: OntologyGraphNode) {
    if (!node.topic || !graph) return;
    setBusyTopic(node.topic);
    setFailure("");
    try {
      const updated = await callCapability<{ revision: number; mappings?: { id: string; topic?: string }[] }>("knowledge.ontology.propose", {
        label: node.topic,
        expectedWorkspace: workspace,
        expectedRevision: graph.draftRevision,
      });
      const createdId = updated.mappings?.find((m) => m.topic === node.topic)?.id ?? node.id;
      onDraftCreated(updated.revision);
      onOpenMapping(createdId, "type");
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusyTopic("");
    }
  }

  function edgePath(edge: OntologyGraphEdge, sameColSlot = 0): string | undefined {
    const from = layout.nodes.get(edge.from);
    const to = layout.nodes.get(edge.to);
    if (!from || !to) return undefined;
    if (from.node.id === to.node.id) {
      const sx = from.x + from.w;
      const sy = from.y + from.h / 2 - 10;
      const ex = from.x + from.w;
      const ey = from.y + from.h / 2 + 10;
      return `M ${sx} ${sy} C ${sx + 44} ${sy - 24}, ${ex + 44} ${ey + 24}, ${ex} ${ey}`;
    }
    const leftToRight = from.colIndex <= to.colIndex;
    const sameCol = from.colIndex === to.colIndex;
    if (sameCol) {
      const sx = from.x + from.w;
      const sy = from.y + from.h / 2;
      const ex = to.x + to.w;
      const ey = to.y + to.h / 2;
      const bulge = 38 + Math.min(44, Math.abs(ey - sy) * 0.16) + (sameColSlot % 4) * 28;
      return `M ${sx} ${sy} C ${sx + bulge} ${sy}, ${ex + bulge} ${ey}, ${ex} ${ey}`;
    }
    const sx = leftToRight ? from.x + from.w : from.x;
    const sy = from.y + from.h / 2;
    const ex = leftToRight ? to.x : to.x + to.w;
    const ey = to.y + to.h / 2;
    const dx = Math.max(44, Math.abs(ex - sx) * 0.45);
    const c1x = leftToRight ? sx + dx : sx - dx;
    const c2x = leftToRight ? ex - dx : ex + dx;
    return `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ey}, ${ex} ${ey}`;
  }

  return <div className="ad-onto-graph" role="region" aria-label={t("admin.ontology.graph.title")}>
    <div className="ad-onto-toolbar">
      <label className="ad-onto-filter">
        <span>{t("admin.ontology.graph.filterSource")}</span>
        <SelectControl className="ad-input" aria-label={t("admin.ontology.graph.filterSource")} value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)}>
          <option value="">{t("admin.ontology.graph.allSources")}</option>
          {(graph?.sources ?? []).map((src) => (
            <option key={src.id} value={src.id}>
              {src.kind === "organization"
                ? t("admin.ontology.graph.sourceOrg")
                : pickLocalized(src.display?.name ?? src.label, src.display?.translations, locale, `admin.module.${src.id}`)}
            </option>
          ))}
        </SelectControl>
      </label>

      <label className="ad-onto-filter">
        <span>{t("admin.ontology.graph.filterVersion")}</span>
        <SelectControl
          className="ad-input"
          key={graph?.draftRevision}
          aria-label={t("admin.ontology.graph.filterVersion")}
          value={versionFilter ?? ""}
          onChange={(e) => setVersionFilter(e.target.value ? Number(e.target.value) : undefined)}
        >
          <option value="">{t("admin.ontology.graph.currentVersion", { draft: graph?.draftRevision ?? 0, published: graph?.publishedVersion ?? 0 })}</option>
          {(graph?.availableVersions ?? []).map((v) => (
            <option key={v} value={v}>{t("admin.ontology.graph.publishedVersion", { version: v })}</option>
          ))}
        </SelectControl>
      </label>

      <div className="ad-onto-zoom" role="group" aria-label={t("admin.ontology.graph.zoomControls")}>
        <button type="button" className="ad-button" aria-label={t("admin.mappings.zoomOut")} onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}>−</button>
        <span className="ad-onto-zoom-label">{Math.round(zoom * 100)}%</span>
        <button type="button" className="ad-button" aria-label={t("admin.mappings.zoomIn")} onClick={() => setZoom((z) => Math.min(2, Math.round((z + 0.15) * 100) / 100))}>+</button>
        <button type="button" className="ad-button" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}>{t("admin.ontology.graph.resetView")}</button>
      </div>
    </div>

    <div className="ad-onto-legend" aria-label={t("admin.ontology.graph.legend")}>
      <span className="ad-onto-legend-item"><i className="ad-onto-swatch core"/>{t("admin.ontology.graph.legendCore")}</span>
      <span className="ad-onto-legend-item"><i className="ad-onto-swatch module"/>{t("admin.ontology.graph.legendModule")}</span>
      <span className="ad-onto-legend-item"><i className="ad-onto-swatch org"/>{t("admin.ontology.graph.legendOrg")}</span>
      <span className="ad-onto-legend-item"><i className="ad-onto-swatch draft"/>{t("admin.ontology.graph.legendDraft")}</span>
    </div>

    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}

    {!graph && !failure && <LoadingBar label={t("admin.loading")}/>}
    {graph && <div className="ad-onto-viewport">
      <svg
        className="ad-onto-svg"
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        width={layout.width}
        height={layout.height}
        role="img"
        aria-label={t("admin.ontology.graph.canvasLabel", { nodes: graph.nodes.length, edges: graph.edges.length })}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <defs>
          <marker id="onto-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor"/>
          </marker>
        </defs>

        <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
          {/* Grouped source swimlanes */}
          {layout.lanes.map((lane) => (
            <g key={lane.id} className={`ad-onto-lane ad-onto-lane-${lane.kind}`} data-source-group={lane.id}>
              <rect x={lane.x} y={lane.y} width={lane.w} height={lane.h} rx={12} ry={12}/>
              <text x={lane.x + 16} y={lane.y + 26} className="ad-onto-lane-title">{lane.label}</text>
            </g>
          ))}

          {/* Keep overlapping relation names in the inspector and expose each path on hover. */}
          {(() => {
            const laneSlots = new Map<string, number>();
            return graph.edges.map((edge) => {
              const isSelfLoop = edge.from === edge.to;
              const fromPos = layout.nodes.get(edge.from);
              const toPos = layout.nodes.get(edge.to);
              let slot = 0;
              if (!isSelfLoop) {
                const bucket = fromPos && toPos
                  ? `${Math.min(fromPos.colIndex, toPos.colIndex)}-${Math.max(fromPos.colIndex, toPos.colIndex)}`
                  : "other";
                slot = laneSlots.get(bucket) ?? 0;
                laneSlots.set(bucket, slot + 1);
              }
              const geom = edgePath(edge, slot);
              if (!geom) return null;
              const isSelected = selectedEdge
                ? selectedEdge.edgeKey === edge.edgeKey
                : selectedId === edge.id || selectedId === edge.from || selectedId === edge.to;
              const isDraft = edge.status === "draft";
              return (
                <g
                  key={edge.edgeKey}
                  className={`ad-onto-edge ad-onto-edge-${edge.sourceKind}${isDraft ? " is-draft" : ""}${isSelected ? " is-selected" : ""}`}
                  data-graph-interactive="true"
                  data-edge-id={edge.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`${edge.label}: ${edge.from} -> ${edge.to}`}
                  onClick={() => clickEdge(edge)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clickEdge(edge); } }}
                >
                  <title>{edge.from} → {edge.label} → {edge.to}</title>
                  <path d={geom} markerEnd="url(#onto-arrow)"/>
                </g>
              );
            });
          })()}

          {/* Entity type nodes */}
          {[...layout.nodes.values()].map(({ node, x, y, w, h }) => {
            const isSelected = selectedId === node.id && !selectedEdge;
            const isDraft = node.status === "draft" || node.status === "suggested";
            const badgeText = node.status === "suggested"
              ? t("admin.ontology.graph.badgeSuggested")
              : node.status === "draft"
                ? t("admin.ontology.graph.badgeDraft")
                : node.sourceKind === "organization"
                  ? "org."
                  : node.sourceGroup;
            return (
              <g
                key={node.id}
                className={`ad-onto-node ad-onto-node-${node.sourceKind}${isDraft ? " is-draft" : ""}${isSelected ? " is-selected" : ""}`}
                transform={`translate(${x} ${y})`}
                data-graph-interactive="true"
                data-node-id={node.id}
                data-node-source={node.sourceGroup}
                data-node-status={node.status}
                role="button"
                tabIndex={0}
                aria-label={`${node.id} (${badgeText})`}
                onClick={() => clickNode(node)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clickNode(node); } }}
              >
                <rect className="ad-onto-node-bg" x={0} y={0} width={w} height={h} rx={10} ry={10}/>
                <rect className="ad-onto-node-accent" x={0} y={0} width={6} height={h} rx={3} ry={3}/>
                <text x={16} y={25} className="ad-onto-node-title">{node.label.length > 22 ? `${node.label.slice(0, 21)}…` : node.label}</text>
                <text x={16} y={44} className="ad-onto-node-sub">
                  {(node.description || node.kindOf || "").slice(0, 28)}{(node.description || "").length > 28 ? "…" : ""}
                </text>
                <text x={16} y={60} className="ad-onto-node-badge">{badgeText}{node.suggestionCount ? ` · ${node.suggestionCount}` : ""}</text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>}

    {/* Selection quick-action bar linking graph selection to the existing draft/preview/publish/rollback editor */}
    {(selectedNode || selectedEdge) && (
      <div className="ad-onto-selection" role="status">
        <div>
          <strong>{selectedEdge ? `${selectedEdge.label} (${selectedEdge.from} → ${selectedEdge.to})` : selectedNode!.id}</strong>
          <p className="ad-hint">{selectedEdge ? selectedEdge.description : selectedNode!.description}</p>
        </div>
        <div className="ad-actions">
          {selectedNode?.status === "suggested" && selectedNode.topic && (
            <button type="button" className="ad-button primary" disabled={busyTopic === selectedNode.topic} onClick={() => void promoteSuggestion(selectedNode)}>
              {t("admin.ontology.graph.promoteSuggestion")}
            </button>
          )}
          {selectedNode && selectedNode.editable && selectedNode.status !== "suggested" && (
            <button type="button" className="ad-button primary" onClick={() => onOpenMapping(selectedNode.id, "type")}>
              {t("admin.ontology.graph.editMapping")}
            </button>
          )}
          {selectedNode && !selectedNode.editable && (
            <button type="button" className="ad-button" onClick={() => onOpenMapping(selectedNode.id, "type", selectedNode.id)}>
              {t("admin.ontology.graph.createFromNode")}
            </button>
          )}
          {selectedEdge && selectedEdge.editable && (
            <button type="button" className="ad-button primary" onClick={() => onOpenMapping(selectedEdge.id, selectedEdge.mapping?.kind ?? "relation")}>
              {t("admin.ontology.graph.editMapping")}
            </button>
          )}
          {selectedEdge && !selectedEdge.editable && (
            <button type="button" className="ad-button" onClick={() => onOpenMapping(selectedEdge.id, "relation", selectedEdge.id)}>
              {t("admin.ontology.graph.createFromEdge")}
            </button>
          )}
        </div>
        {connections.length > 0 && <div className="ad-onto-connections" role="group" aria-label={t("admin.ontology.relations")}>
          {connections.map(edge => <button type="button" key={edge.edgeKey} onClick={() => clickEdge(edge)}>
            {edge.from === selectedId ? `${edge.label} → ${edge.to}` : `${edge.from} → ${edge.label}`}
          </button>)}
        </div>}
        {selectedEdge && <div className="ad-onto-connections">
          {[...new Set([selectedEdge.from, selectedEdge.to])].map(id => {
            const node = layout.nodes.get(id)?.node;
            return node && <button type="button" key={id} onClick={() => clickNode(node)}>{id}</button>;
          })}
        </div>}
      </div>
    )}
  </div>;
}
