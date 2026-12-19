import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { displayDateTime } from "@open-workspace/client-core/model";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronDown, ExternalLink } from "@open-workspace/client-core/ui/icons";
import type { GraphContext } from "@open-workspace/core/knowledge";
import type { WorkspaceRequest } from "@open-workspace/core/request";

// Only recognize the scoped graph read. Do not interpret a draft or follow URLs from it.
function reviewEntity(input: WorkspaceRequest["input"]) {
  const definition = input?.definition as { do?: { review?: { call?: unknown; with?: { entity?: unknown } } }[] } | undefined;
  const step = definition?.do?.[0]?.review;
  const id = step?.with?.entity;
  if (typeof step?.call !== "string" || !/^knowledge\.graph\.context:\d+@default$/.test(step.call)) return;
  return typeof id === "string" && /^(?:outside:)?[a-f0-9]{64}$/.test(id) ? id : undefined;
}

interface Evidence {
  name: string;
  owner?: string;
  observed?: string;
  at?: string;
  task?: string;
  current: boolean;
}

/** Resolve names and responsibility only when opened, with the reader's current grants. */
function EvidenceDetails({ entity }: { entity: string }) {
  const t = useT();
  const [evidence, setEvidence] = useState<Evidence | null>();
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function resolve(): Promise<Evidence | null> {
      const graph = await callCapability<GraphContext>("knowledge.graph.context", { entity }, options);
      const item = graph.entities.find(entry => entry.id === entity);
      if (item?.resource?.type === "todos.item") {
        const task = await callCapability<{
          title: string; state: string; owner: { name?: string }; assignedTo?: { name?: string }; updatedAt: string;
        }>("todos.item.get", { item: item.resource.id }, options);
        return { name: task.title, task: item.resource.id, owner: (task.assignedTo ?? task.owner).name, at: task.updatedAt, current: task.state === "open" };
      }
      if (!item?.name) return null;
      return { name: item.name, at: item.observation?.seenAt, observed: item.observation?.status, current: graph.risks.some(risk => risk.entity === entity) };
    }
    void resolve().catch(() => null).then(result => { if (!controller.signal.aborted) setEvidence(result); });
    return () => controller.abort();
  }, [entity]);
  if (!evidence) return evidence === null ? <span role="status">{t("copilot.work.sourceUnavailable")}</span> : <LoadingBar label={t("copilot.loading")}/>;
  return <div className="ag-flow-source">
    <strong><UserText>{evidence.name}</UserText></strong>
    {evidence.owner && <span>{t("copilot.work.responsible", { name: evidence.owner })}</span>}
    {evidence.observed && <span>{t("copilot.work.observation", { status: evidence.observed })}</span>}
    {evidence.at && <span>{t("copilot.work.sourceTime", { time: displayDateTime(evidence.at) })}</span>}
    {!evidence.current && <span>{t("copilot.work.noLongerOpen")}</span>}
    {evidence.task && <a className="ag-link" href={`#/calendar/tasks/item/${encodeURIComponent(evidence.task)}`}><ExternalLink size={16}/>{t("copilot.work.viewTask")}</a>}
  </div>;
}

export function FlowReview({ input }: { input: WorkspaceRequest["input"] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const entity = reviewEntity(input);
  if (!entity) return null;
  return <details className="ag-flow-review" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("copilot.work.evidence")}<ChevronDown size={18}/></summary>
    {open && <EvidenceDetails key={entity} entity={entity}/>}
  </details>;
}
