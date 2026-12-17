import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { EVENT_STORAGE_DAYS, type EventStorageDays, type EventEnvelope } from "@open-workspace/core/event";
import { auditActedByOf, type AuditRecord, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";

const sources = ["drive", "chat", "tasks", "approvals"] as const;
type Source = typeof sources[number];
interface Input { from: number; to: number; sources: Source[] }
interface Fact {
  source: Source;
  action: "created" | "edited" | "sent" | "completed" | "submitted" | "decided" | "returned";
  id: string;
  at: number;
  title?: string;
}
interface Dependencies {
  events: Pick<Events, "list">;
  audit: Pick<AuditRepository, "list">;
  registry: Pick<CapabilityRegistry, "execute">;
  now(): number;
  retention(workspace: string): Promise<EventStorageDays>;
}

const day = 86400000;
const pageSize = 500;

function eventFact(event: EventEnvelope, me: string): Fact | undefined {
  const data = event.data as Record<string, string | boolean>;
  const at = Date.parse(event.time);
  switch (event.type) {
    case "files.file.created":
    case "files.file.saved":
    case "office.document.committed":
      if (typeof data.id !== "string") return;
      return { source: "drive", id: data.id, at, action: event.type === "files.file.created" ? "created" : "edited" };
    case "chat.message.created":
      if (data.sender === me && typeof data.conversation === "string") {
        return { source: "chat", id: data.conversation, at, action: "sent" };
      }
      return;
    case "todos.item.completed":
      if (!data.skipped && typeof data.item === "string") return { source: "tasks", id: data.item, at, action: "completed" };
      return;
    case "approvals.request.created":
      if (data.requesterId === me && typeof data.requestId === "string") return { source: "approvals", id: data.requestId, at, action: "submitted" };
      return;
    case "approvals.request.decided":
      if (data.decidedBy === me && typeof data.requestId === "string") return { source: "approvals", id: data.requestId, at, action: "decided" };
      return;
    case "approvals.request.returned":
      if (data.returnedBy === me && typeof data.requestId === "string") return { source: "approvals", id: data.requestId, at, action: "returned" };
  }
}

// A successful call alone does not prove a change. Only use an explicit resource and an unambiguous act.
// In particular a successful todos.item.complete can be a skipped occurrence.
function auditedFact(row: AuditRecord): Fact | undefined {
  const resource = row.operation?.resource;
  if (!resource || resource.workspace !== row.workspace) return;
  const { id } = resource;
  const at = row.at;
  if (resource.type === "drive.file" && row.capability === "office.document.create") {
    return { source: "drive", id, at, action: "created" };
  }
  if (resource.type !== "approvals.request") return;
  switch (row.capability) {
    case "approvals.request.create": return { source: "approvals", id, at, action: "submitted" };
    case "approvals.request.decide": return { source: "approvals", id, at, action: "decided" };
    case "approvals.request.return": return { source: "approvals", id, at, action: "returned" };
  }
}

function sourceOfWrite(capability: string): Source | undefined {
  switch (capability) {
    case "todos.item.complete": return "tasks";
    case "chat.message.send": return "chat";
    case "drive.file.create": case "drive.file.save": case "office.document.create": case "office.document.commit": return "drive";
    case "approvals.request.create": case "approvals.request.decide": case "approvals.request.return": return "approvals";
  }
}

async function history(deps: Dependencies, input: Input, context: ExecutionContext) {
  const { actor, workspace } = context;
  if (actor.kind !== "person") throw new WorkspaceError("forbidden", "Personal history requires a person.");
  const now = deps.now();
  const to = Math.min(input.to, now + 1);
  if (input.from >= to || input.to - input.from > (Math.max(...EVENT_STORAGE_DAYS.options) + 1) * day) {
    throw new WorkspaceError("invalid_input", "Choose a valid work activity range.");
  }
  const retentionDays = await deps.retention(workspace);
  const from = Math.max(input.from, now - retentionDays * day);
  const requested = new Set(input.sources);
  const partial = new Set<Source>();
  const assisted = new Set<string>();
  const older = new Map<string, Fact>();
  if (input.from < from) for (const source of requested) partial.add(source);
  if (from >= to || !requested.size) return { retentionDays, facts: [], partial: [...partial] };
  // Even after an increase, only the shortest policy is guaranteed across older deployments.
  // Past that point, match successful writes to retained events before claiming full coverage.
  const guaranteed = now - Math.min(...EVENT_STORAGE_DAYS.options) * day;
  const writes = new Map<string, Source>();
  let before: string | undefined;
  do {
    const rows = await deps.audit.list({
      workspace, actor: actor.id, from, to, outcome: "done", before, limit: pageSize,
      actedBy: from >= guaranteed ? "agent" : undefined,
    });
    for (const row of rows) {
      if (row.workspace !== workspace || row.actor.id !== actor.id || row.actor.kind !== "person" || row.outcome !== "done") continue;
      if (auditActedByOf(row) === "agent") {
        assisted.add(row.requestId);
        continue;
      }
      if (row.at >= guaranteed || row.at < from || row.at >= to) continue;
      const source = sourceOfWrite(row.capability);
      if (source && requested.has(source)) writes.set(row.requestId, source);
      const fact = auditedFact(row);
      if (fact && requested.has(fact.source)) older.set(row.requestId, fact);
    }
    before = rows.length === pageSize ? rows.at(-1)?.id : undefined;
  } while (before);

  const candidates: Fact[] = [];
  do {
    const page = await deps.events.list({ workspace, actorId: actor.id, reader: actor, since: from, until: to, before, limit: pageSize });
    for (const event of page) {
      if (event.workspace !== workspace || event.actorid !== actor.id || event.actorkind !== "person" || assisted.has(event.requestid)) continue;
      if (event.type === "todos.item.completed") writes.delete(event.requestid);
      const fact = eventFact(event, actor.id);
      if (!fact || !requested.has(fact.source) || !(fact.at >= from && fact.at < to)) continue;
      writes.delete(event.requestid);
      older.delete(event.requestid);
      candidates.push(fact);
    }
    before = page.length === pageSize ? page.at(-1)?.id : undefined;
  } while (before);
  for (const source of writes.values()) partial.add(source);
  candidates.push(...older.values());

  // A past action is never an access grant. Re-read under the live principal, even for an old report.
  const read = <T>(id: string, input: object) => deps.registry.execute(id, input, context) as Promise<T>;
  const facts: Fact[] = [];
  for (const source of requested) {
    const rows = candidates.filter(row => row.source === source);
    if (!rows.length) continue;
    try {
      if (source === "approvals") {
        const titles = new Map<string, string>();
        for (const id of new Set(rows.map(row => row.id))) {
          try {
            const request = await read<{ title: string }>("approvals.request.get", { id });
            titles.set(id, request.title);
          } catch (error) {
            if (!isWorkspaceError(error) || !["forbidden", "not_found"].includes(error.code)) throw error;
          }
        }
        for (const row of rows) if (titles.has(row.id)) facts.push({ ...row, title: titles.get(row.id) });
        continue;
      }
      type Item = { id: string; firstDaySample?: boolean };
      let visible: Item[];
      if (source === "tasks") visible = (await read<{ items: Item[] }>("todos.item.list", { view: "all" })).items;
      else if (source === "chat") visible = await read<Item[]>("chat.conversation.list", {});
      else visible = await read<Item[]>("drive.file.list", {});
      const ids = new Set(visible.filter(row => !row.firstDaySample).map(row => row.id));
      for (const row of rows) if (ids.has(row.id)) facts.push(row);
    } catch {
      partial.add(source);
    }
  }
  return { retentionDays, facts, partial: [...partial] };
}

export function personalHistory(deps: Dependencies): Capability {
  return {
    definition: {
      id: "workbench.activity.list", version: 1, module: "workbench", execution: "inline", openWorld: false,
      kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      channels: ["http", "mcp", "cli", "automation"], acts: [{ act: "read", resource: "identity.activity" }],
      description: "Lists the caller's own recorded actions on currently readable resources in a half-open time interval within the organization’s event storage window. Returns the effective retentionDays even when sources is empty. Excludes identified agent work and skipped tasks. Partial names sources with incomplete coverage.",
      input: {
        type: "object", additionalProperties: false, required: ["from", "to", "sources"],
        properties: {
          from: { type: "integer", minimum: 0, description: "Inclusive start in epoch milliseconds." },
          to: { type: "integer", minimum: 1, description: "Exclusive end in epoch milliseconds. Older ranges are clipped to the organization’s storage window and marked partial." },
          sources: { type: "array", minItems: 0, maxItems: 4, items: { type: "string", enum: [...sources] } },
        },
      },
      output: {
        type: "object", required: ["facts", "partial", "retentionDays"], additionalProperties: false,
        properties: {
          retentionDays: { type: "integer", enum: [...EVENT_STORAGE_DAYS.options] },
          partial: { type: "array", items: { type: "string", enum: [...sources] } },
          facts: { type: "array", items: { type: "object", required: ["source", "action", "id", "at"], additionalProperties: false,
            properties: { source: { type: "string", enum: [...sources] }, action: { type: "string" }, id: { type: "string" },
              at: { type: "integer" }, title: { type: "string" } } } },
        },
      },
    },
    run: (input, context) => history(deps, input as unknown as Input, context),
  };
}
