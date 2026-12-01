import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { addDays, dateOf, epochMilliseconds, instant, type ITimeService, type Instant, type PlainDate } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { effectiveWorkingHours, nextWorking, workingToday } from "./hours.ts";
import type { Routine } from "./work.ts";
import type { DueTodo } from "./repository.ts";

interface Todo { id: string; title: string; owner: { id: string }; state: string; due?: { date: PlainDate; at?: Instant } }
type Registry = Pick<CapabilityRegistry, "definitions" | "execute">;
const list = "todos.item.list";
const kind = "copilot.agent.dueReminder";
const zoneOf = (context: ExecutionContext) => context.localization?.timeZone ?? "UTC";

function dueDate(todo: Todo, context: ExecutionContext, time: ITimeService) {
  if (todo.state !== "open" || todo.owner.id !== context.actor.id) return;
  return todo.due?.at ? dateOf(time.toLocal(todo.due.at, zoneOf(context))) : todo.due?.date;
}

/** Read the title only while the employee still owns this open to-do with the same due date. */
export async function currentDueTodo(registry: Pick<Registry, "execute">, context: ExecutionContext, time: ITimeService, due: DueTodo) {
  try {
    const todo = await registry.execute("todos.item.get", { item: due.item }, context) as Todo;
    if (dueDate(todo, context, time) === due.date) return { id: todo.id, title: todo.title };
  } catch (error) {
    if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled"].includes(error.code)) throw error;
  }
}

export function defineDueReminders(options: {
  registry: Registry; tasks: Tasks; queue: string; time: ITimeService; now(): number;
  localized(context: ExecutionContext): Promise<ExecutionContext>;
  acting(context: ExecutionContext): Promise<ExecutionContext>;
  active(context: ExecutionContext): Promise<boolean>;
  deliver(context: ExecutionContext, due: DueTodo, key: string, discoveredAt: number): Promise<void>;
}): Routine {
  const { registry, time, tasks } = options;
  const tomorrow = (context: ExecutionContext, at: number) => addDays(dateOf(time.toLocal(instant(at), zoneOf(context))), 1);
  const keyOf = (person: string, due: DueTodo) => "due-" + createHash("sha256").update(JSON.stringify([person, due.item, due.date])).digest("hex");

  tasks.define({ kind, queue: options.queue, maxAttempts: 12, description: "Reminds the employee privately about an open to-do due tomorrow after checking its current deadline and their working hours.",
    async run(input: { person: string; due: DueTodo; discoveredAt: number }, run) {
      if (run.context.actor.id !== input.person) return;
      const context = await options.localized(run.context);
      const at = options.now();
      if (tomorrow(context, at) !== input.due.date || !await options.active(context)) return;
      const midnight = epochMilliseconds(time.dayBounds(input.due.date, zoneOf(context)).start);
      const next = nextWorking(await effectiveWorkingHours(registry, context, at, true), at, time, midnight);
      if (next === undefined) return;
      if (next > at) throw new RetryLater("The reminder waits for the employee's working hours.", next - at);
      if (await currentDueTodo(registry, await options.acting(context), time, input.due)) {
        run.signal.throwIfAborted();
        await options.deliver(context, input.due, keyOf(input.person, input.due), input.discoveredAt);
      }
    },
  });
  return {
    id: "dueTomorrow", due: () => registry.definitions().some(definition => definition.id === list),
    async run(caller, at, signal) {
      const context = await options.localized(caller);
      if (!await workingToday(registry, context, at)) return;
      const date = tomorrow(context, at);
      const { start, end } = time.dayBounds(date, zoneOf(context));
      const { items } = await registry.execute(list, { view: "open", from: start, to: end, timeZone: zoneOf(context) }, await options.acting(context)) as { items: Todo[] };
      for (const todo of items) {
        signal.throwIfAborted();
        // The Tasks range also includes planned blocks and shared lists.
        if (dueDate(todo, context, time) !== date) continue;
        const due = { item: todo.id, date };
        await tasks.enqueue(kind, { person: context.actor.id, due, discoveredAt: at }, context, { idempotencyKey: keyOf(context.actor.id, due) });
      }
    },
  };
}
