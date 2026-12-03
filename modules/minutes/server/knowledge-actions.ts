import type { MeetingSummary, SummaryItem, Transcript } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgeFollowThrough } from "@open-workspace/core/knowledge";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { IndexedSource, LinkedSourceAllowed } from "@open-workspace/server-core/knowledge";
import { productRead } from "@open-workspace/server-core/knowledge-query";

/** Only fields already disclosed by Tasks to this particular reader. */
interface ReadTodo {
  id: string; list: string; title: string; version: number; state: string; owner: KnowledgeFollowThrough["owner"];
  source?: { available: boolean; type: string; id?: string; anchor?: { kind: string; id: string } };
  agentWork?: { state: string; file?: string; acceptedDigest?: string; acceptedLink?: string };
}

export function meetingActionEvidence(registry: CapabilityRegistry, documents?: Documents, authorization?: Authorization): NonNullable<IndexedSource["followThrough"]> {
  async function accepted(context: ExecutionContext, summary: string, item: number, id: string, allowed: LinkedSourceAllowed) {
    const get = () => productRead<ReadTodo>(registry, context, "todos.item.get", { item: id });
    const row = await get();
    if (!row || (row.state !== "open" && row.state !== "done") || !row.source?.available || row.source.type !== "minutes.summary"
      || row.source.id !== summary || row.source.anchor?.kind !== "action" || row.source.anchor.id !== String(item)) return;
    const { workspace } = context;
    const list = { workspace, type: "todos.list", id: row.list };
    if (!await allowed("todos", list)) return;
    const todo: KnowledgeFollowThrough["todo"] = { resource: { workspace, type: "todos.item", id }, href: "#/calendar/tasks/item/" + encodeURIComponent(id),
      title: row.title, version: row.version, state: row.state };
    const work = row.agentWork;
    let delivered: KnowledgeFollowThrough["delivered"];
    if (work?.state === "accepted" && work.file && work.acceptedDigest && work.acceptedLink && documents && await allowed("drive")) {
      const file = { workspace, type: "drive.file", id: work.file };
      const included = async () => {
        const entry = await documents.find(callerOf(context), file.id);
        return entry && !((await authorization?.protectedPlaces?.(workspace, file))?.length)
          && await allowed("drive", entry.parentId ? { ...file, id: entry.parentId } : undefined);
      };
      try {
        if (await included()) {
          const text = await productRead<string>(registry, context, "office.doc.read", { id: file.id, expectedDigest: work.acceptedDigest });
          if (text !== undefined && await included()) delivered = { resource: file, href: work.acceptedLink, digest: work.acceptedDigest };
        }
      } catch (error) {
        if (!isWorkspaceError(error) || error.code !== "precondition_failed") throw error;
      }
      // A change of owner or a withdrawn task share while Office was reading also withdraws the old link.
      if ((await get())?.version !== row.version || !await allowed("todos", list)) return;
    }
    return { todo, owner: row.owner, ...(delivered && { delivered }) };
  }
  return async (context, resource, citations, allowed) => {
    const found = new Map<string, KnowledgeFollowThrough[]>();
    if (!await allowed("todos")) return found;
    const summary = await productRead<MeetingSummary>(registry, context, "minutes.summary.get", { summary: resource.id });
    if (!summary || summary.state !== "ready" || !summary.structuredResult.some(point => point.todo)) return found;
    const transcript = await productRead<Transcript>(registry, context, "transcription.transcript.get", { transcript: summary.transcriptRef.id });
    if (!transcript || transcript.state !== "ready" || transcript.revision !== summary.sourceRevision) return found;
    const confirmed = new Map(transcript.segments.filter(part => part.speaker.confirmedUserId).map(part => [part.segmentId, part]));
    const verified = (cite: SummaryItem["evidence"][number]) => {
      const spoken = confirmed.get(cite.segmentId);
      return spoken && cite.transcriptRevision === transcript.revision && cite.startMs === spoken.startMs && cite.endMs === spoken.endMs;
    };
    const actions = summary.structuredResult.flatMap((point, item) => point.kind === "action" && point.todo ? [{ point, item, id: point.todo }] : []);
    const tasks = new Map<string, Awaited<ReturnType<typeof accepted>>>();
    for (const { id, revision, anchor } of citations) {
      if (anchor.kind !== "minutes" || revision !== String(summary.revision) || anchor.revision !== summary.revision) continue;
      const point = summary.structuredResult[anchor.item];
      if (point?.kind !== "decision" && point?.kind !== "action") continue;
      const speech = point.evidence.filter(verified);
      for (const action of actions) {
        if (point.kind === "action" && action.item !== anchor.item) continue;
        const common = speech.find(cite => action.point.evidence.some(other => other.segmentId === cite.segmentId && verified(other)));
        if (!common) continue;
        if (!tasks.has(action.id)) tasks.set(action.id, await accepted(context, summary.id, action.item, action.id, allowed));
        const current = tasks.get(action.id);
        if (!current) continue;
        const index = point.evidence.indexOf(common);
        const href = "#/meet/minutes/" + encodeURIComponent(summary.id) + "/" + anchor.item + "/" + summary.revision + (index ? "/" + index : "");
        const evidence: KnowledgeFollowThrough = { ...current, basis: point.kind === "action" ? "action" : "sharedSpeech",
          speech: { kind: "minutes", revision: summary.revision, item: anchor.item, segmentId: common.segmentId, startMs: common.startMs, endMs: common.endMs, href } };
        const list = found.get(id) ?? [];
        list.push(evidence);
        found.set(id, list);
      }
    }
    return found;
  };
}
