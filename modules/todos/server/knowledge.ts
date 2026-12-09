import type { ExecutionContext } from "@open-workspace/core/context";
import type { PassageAnchor } from "@open-workspace/core/knowledge";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { productPage, productPassages, productRead } from "@open-workspace/server-core/knowledge-query";
import { LIST, TODO, type TodoView } from "./definitions.ts";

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

export function todoKnowledge(registry: CapabilityRegistry): NativeKnowledgeSource {
  function passages(context: ExecutionContext, todo: TodoView) {
    if (todo.state === "dismissed") return [];
    const anchor = buildTaskAnchor(todo);
    if (!anchor) return [];
    return productPassages({ context, type: TODO, id: todo.id, revision: String(todo.version), at: Date.parse(todo.updatedAt),
      places: [{ type: LIST, id: todo.list }], href: "#/calendar/tasks/item/" + encodeURIComponent(todo.id),
      people: [todo.owner.id, ...(todo.assignedTo ? [todo.assignedTo.id] : []), ...(todo.assignedBy ? [todo.assignedBy.id] : []),
        ...todo.related.map(person => person.id)], fields: [["title", todo.title], ["notes", todo.notes]] })
      .map(hit => ({ ...hit, anchor }));
  }
  return {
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
}
