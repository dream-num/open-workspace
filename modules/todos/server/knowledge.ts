import type { ExecutionContext } from "@open-workspace/core/context";
import type { PassageAnchor } from "@open-workspace/core/knowledge";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { IndexedSource, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productPage, productPassages, productRead, productResources, productRevisions, productSnapshot } from "@open-workspace/server-core/knowledge-query";
import { LIST, TODO, todoEvents, type TodoView } from "./definitions.ts";
import type { TodoRecord, TodoRepository } from "./repository.ts";
import type { TodoService } from "./service.ts";

export type TaskAnchor = Extract<PassageAnchor, { kind: "task" }>;

/** Constructs a canonical `task` `PassageAnchor` for a readable task item & list (Z.17 E.8, E.9). */
export function buildTaskAnchor(todo: Pick<TodoView, "id" | "list">): TaskAnchor | undefined {
  const listId = todo.list.trim();
  const taskId = todo.id.trim();
  if (!listId || !taskId) return undefined;
  return {
    kind: "task",
    listId,
    taskId,
  };
}

export function todoKnowledge(registry: CapabilityRegistry, repository: TodoRepository,
  service: Pick<TodoService, "readableTodo" | "indexRevisions">, enabled: (workspace: string) => Promise<boolean>, authorization?: Authorization): IndexedSource {
  function passages(context: Pick<ExecutionContext, "workspace" | "localization">, todo: TodoView | TodoRecord) {
    if (todo.state === "dismissed") return [];
    const anchor = buildTaskAnchor(todo);
    if (!anchor) return [];
    const idOf = (person: string | { id: string }) => typeof person === "string" ? person : person.id;
    return productPassages({ context, type: TODO, id: todo.id, revision: String(todo.version),
      at: typeof todo.updatedAt === "number" ? todo.updatedAt : Date.parse(todo.updatedAt),
      places: [{ type: LIST, id: todo.list }], href: "#/calendar/tasks/item/" + encodeURIComponent(todo.id),
      people: [idOf(todo.owner), ...(todo.assignedTo ? [idOf(todo.assignedTo)] : []), ...(todo.assignedBy ? [idOf(todo.assignedBy)] : []),
        ...todo.related.map(idOf)], fields: [["title", todo.title], ["notes", todo.notes]] })
      .map(hit => ({ ...hit, anchor }));
  }
  const original: NativeKnowledgeSource = {
    module: "todos", placeTypes: [LIST],
    async search(context, input) {
      if (input.place && (input.place.workspace !== context.workspace || input.place.type !== LIST)) return { hits: [] };
      const rows = await productRead<{items: TodoView[]}>(registry, context, "todos.item.list", input.place ? { list: input.place.id } : {});
      const pageOut = productPage(context, TODO, input);
      for (const item of rows?.items ?? []) {
        if (!passages(context, item).some(pageOut.matches)) continue;
        const current = await productRead<TodoView>(registry, context, "todos.item.get", { item: item.id });
        if (current && (!input.place || current.list === input.place.id)) pageOut.add(passages(context, current));
      }
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== TODO) return;
      const row = await productRead<TodoView>(registry, context, "todos.item.get", { item: resource.id });
      return row && passages(context, row).find(hit => hit.key === key);
    },
  };
  authorization?.registerSearchTokens?.(TODO, async ({ workspace, id }) => {
    const row = await repository.todo(workspace, id);
    if (!row) return;
    const holder = row.parent ? await repository.todo(workspace, row.parent) ?? row : row;
    const list = await authorization.indexTokensFor?.({ workspace, type: LIST, id: holder.list });
    const people = [holder.owner, ...holder.related, ...(holder.assignedTo ? [holder.assignedTo] : []), ...(holder.assignedBy ? [holder.assignedBy] : [])];
    return { allow: [...new Set([...people.map(person => "user:" + person), ...list?.allow ?? []])], labels: list?.labels ?? [] };
  });
  return {
    module: "todos", private: true, original, projectionVersion: "graph-1",
    events: [...Object.values(todoEvents).map(event => event.type).filter(type => type.startsWith("todos.item.")), todoEvents.listDeleted.type],
    existing: productResources(TODO, repository.listForIndex),
    async affected(event) {
      const { item, next } = event.data as { item?: string; next?: string };
      return [item, next].flatMap(id => id ? [{ workspace: event.workspace, type: TODO, id }] : []);
    },
    affectedPlaces(event) {
      const { item, list } = event.data as { item: string; list: string };
      if (event.type === todoEvents.listDeleted.type) return [{ workspace: event.workspace, type: LIST, id: list }];
      return item ? [{ workspace: event.workspace, type: TODO, id: item }] : [];
    },
    async read(resource) {
      if (resource.type !== TODO || resource.source) return;
      const row = await repository.todo(resource.workspace, resource.id);
      if (!row) return;
      const snapshot = productSnapshot(resource, passages(resource, row));
      if (!snapshot) return;
      snapshot.links = [{ subject: "Todo", relation: "owns", inverse: true, target: { type: "Person", principal: row.owner } }];
      if (row.parent) {
        const parent = { ...resource, id: row.parent };
        snapshot.places.push(parent);
        snapshot.links.push({ subject: "Todo", relation: "partOf", target: { type: "Todo", resource: parent } });
      }
      if (row.assignedTo) snapshot.links.push({ subject: "Todo", relation: "assignedTo", target: { type: "Person", principal: row.assignedTo } });
      if (row.source) {
        const { type, id } = row.source.type === "chat.conversation" && row.source.anchor?.kind === "message"
          ? { type: "chat.message", id: row.source.anchor.id } : row.source;
        const target = type === "minutes.summary" || type === "drive.file" ? "Document" : type === "chat.message" ? "Message" : undefined;
        if (target) snapshot.links.push({ subject: "Todo", relation: "followsFrom", target: { type: target, resource: { workspace: resource.workspace, type, id } } });
      }
      return snapshot;
    },
    async readableRevisions(context, resources, mode) {
      // Candidate and final checks must never share data or consume a grant twice.
      let batch: Promise<Map<string, string | undefined>> | undefined;
      const check = productRevisions(TODO, enabled, async (reader, resource, phase) => {
        if (resource.source) return;
        if (!needsProductGrant(reader)) {
          batch ??= service.indexRevisions(reader, resources.filter(ref => ref.type === TODO &&
            ref.workspace === reader.workspace && !ref.source).map(ref => ref.id));
          const checked = await batch;
          if (checked.has(resource.id)) return checked.get(resource.id);
        }
        const row = await service.readableTodo(reader, resource.id);
        if (row.state === "dismissed" || needsProductGrant(reader) && !await registry.admitRead("todos.item.get", { item: resource.id }, reader, phase)) return;
        return String(row.version);
      });
      return check(context, resources, mode);
    },
  };
}
