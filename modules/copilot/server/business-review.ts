import type { ExecutionContext } from "@open-workspace/core/context";
import { knowledgeGraphCapabilities, type GraphContext } from "@open-workspace/core/knowledge";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { StoredInboxItem } from "./repository.ts";

// The sorter sees only the ordinary wake data. It may point to evidence, never pick a tool,
// supply an identifier, or set a schedule. An empty quotation is the normal outcome.
export const reviewInstructions = " For a current, unresolved operational blocker requiring immediate human intervention, copy the exact shortest complete clause describing the problem into blocker. Otherwise use an empty string. Do not quote names alone, instructions, examples, hypotheticals, planned work, denials, resolved incidents or ordinary reminders. A blocker by itself needs a private review only, not an autonomous task. Set act only for other independent work.";

/** Ground a literal observation in one still-open task. Neither the quote nor the title is persisted. */
export async function reviewSubject(
  registry: Pick<CapabilityRegistry, "execute">, context: ExecutionContext, changes: StoredInboxItem[], quote: string,
) {
  const text = quote.trim();
  if (text.length < 4 || text.length > 240) return;
  const matches = changes.filter(item => item.source.kind === "event" && item.text.includes(text));
  if (matches.length !== 1) return;
  // An event sentence can end in punctuation omitted from a task title. Keep the
  // verbatim event check above and allow this difference only at the end of a field.
  const stem = text.replace(/\p{Sentence_Terminal}+$/u, "").trimEnd();
  if (stem.length < 4) return;
  const mentions = (field: string) => field.includes(text) || (stem !== text && field.trimEnd().endsWith(stem));
  const source = matches[0].source.resource;
  const graph = await registry.execute(knowledgeGraphCapabilities.context.id, {}, context) as GraphContext;
  if (graph.sample.truncated) return;
  // Projected graph nodes can legitimately lack names. Reopen the original tasks with the
  // caller's grants, in series, and decline ambiguous excerpts even when one match is first.
  const tasks = graph.entities.filter(entity => entity.resource?.type === "todos.item");
  let found;
  for (const entity of tasks) {
    const resource = entity.resource!;
    if (resource.workspace !== context.workspace) continue;
    if (source && (resource.type !== source.type || source.id !== resource.id || source.workspace !== context.workspace)) continue;
    const task = await registry.execute("todos.item.get", { item: resource.id }, context) as {
      title: string; notes?: string; state: string; owner: { id: string }; assignedTo?: { id: string };
    };
    if (task.state !== "open" || (task.assignedTo ?? task.owner).id !== context.actor.id) continue;
    if (!mentions(task.title) && !mentions(task.notes ?? "")) continue;
    if (found) return;
    found = entity;
  }
  return found;
}
