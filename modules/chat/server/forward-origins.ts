import { WorkspaceError } from "@open-workspace/core/errors";
import type { ChatRepository, ForwardOrigin } from "./repository.ts";

export async function originalForwardReceipts(repository: ChatRepository, workspace: string, messages: string[],
  page?: { message: string; origin: ForwardOrigin }[]) {
  const receipts = page ?? await repository.forwardOrigins(workspace, messages);
  // A timeline can contain several copies of one source. Read each older receipt once per page.
  const checked = new Set(messages);
  const earlier = new Map<string, ForwardOrigin>();
  let level = receipts;
  while (level.length) {
    const missing = new Set<string>();
    for (const { message, origin } of level) {
      earlier.set(message, origin);
      if (!checked.has(origin.message)) missing.add(origin.message);
    }
    if (!missing.size) break;
    for (const id of missing) checked.add(id);
    level = await repository.forwardOrigins(workspace, [...missing]);
  }
  return receipts.map(({ message, origin }) => {
    const visited = new Set([message]);
    while (earlier.has(origin.message)) {
      if (visited.has(origin.message)) throw new WorkspaceError("conflict", "The original forward could not be determined.");
      visited.add(origin.message);
      origin = earlier.get(origin.message)!;
    }
    return { message, origin };
  });
}
