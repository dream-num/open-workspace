import { MentionNotice } from "@open-workspace/client-core/people/MentionNotice";
import type { PendingMention } from "@open-workspace/core/mention";
import { todosApi } from "./todos";

/*
 * The platform's notice after someone was added to a to-do with @ (MN1, decision 0094): "Bob will be notified in 5
 * seconds", with Undo. The delay and the undo are the notifications module's; what is To-dos' own is what Undo takes
 * back here. The server has dropped what it held, so the person is told nothing, and they are taken out of the
 * related members again, since in a to-do being related is all the mention did (CAL-007).
 */
export function TodoMentionNotice({ onChanged, onFail }: { onChanged(): void; onFail?(failure: unknown): void }) {
  const unrelate = async (undone: PendingMention[]) => {
    for (const mention of undone) {
      if (mention.resource?.type !== "todos.item") continue;
      try {
        const todo = await todosApi.get(mention.resource.id);
        if (todo.related.some((person) => person.id === mention.person.id)) {
          await todosApi.update(todo.id, { related: todo.related.filter((person) => person.id !== mention.person.id).map((person) => person.id) });
        }
      } catch (failure) { onFail?.(failure); }
    }
    onChanged();
  };
  return <MentionNotice app="todos" onUndone={(undone) => void unrelate(undone)}/>;
}
