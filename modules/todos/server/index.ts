import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * To-dos people and agents keep: lists, due dates and planned times, repeats, steps, related members and where each came from.
 */
export const todos: ServerModule = {
  manifest: { id: "todos", version: "0.1.0", platform: PLATFORM_API },
  start() {
    return { status: () => ({ ready: true }) };
  },
};
