import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { createTimeService } from "@open-workspace/intl/time";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { BUSY_TIME } from "@open-workspace/server-core/busy";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { DIRECTORY } from "@open-workspace/server-core/directory";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { todoEvents } from "./definitions.ts";
import { TODO_REPOSITORY } from "./repository.ts";
import { DEFAULT_REMINDER_MINUTES, todoService } from "./service.ts";

/*
 * To-dos (L2; decision 0029): lists, to-dos with a source, a due date with or without a time and a planned time,
 * repeating to-dos, steps, related members and assigning, served over HTTP, MCP, the command line and flows, each
 * change a declared event. The calendar draws them from these capabilities and counts their planned blocks as busy
 * through BUSY_TIME; the page's Tasks view is the calendar's, behind its switch (CAL-001).
 *
 * Left for the packages after it: L3 proposes action items of minutes as pending to-dos through todos.item.create
 * with proposed and a source anchored at the action item, and finds one it proposed before by that source; L4 lets a
 * person's Workspace Agent work through the same capabilities, which already hold an agent to its own rules.
 */

const settings: ConfigDefinition[] = [{
  key: "todos.reminderMinutes", version: 1, type: "integer", label: "Reminder before a due time",
  description: "How many minutes before a to-do's due time its owner is reminded, as Google Calendar's default notification is 30 minutes before. 0 reminds at the due time.",
  default: DEFAULT_REMINDER_MINUTES, minimum: 0, maximum: 10080, scopes: ["organization", "user"], effect: "live",
}];

/** What the module tells people, rendered for each reader in their language (K3). */
const texts = {
  "en-US": {
    "todos.notify.assigned": "{actor} gave you a task: {title}",
    "todos.notify.done": "{actor} finished {title}",
    "todos.notify.reopened": "{actor} opened {title} again",
    "todos.notify.dates": "{actor} changed when {title} is due",
    "todos.notify.reminder": "{title} is due at {at}",
  },
  "zh-CN": {
    "todos.notify.assigned": "{actor} 给您分配了任务：{title}",
    "todos.notify.done": "{actor} 完成了 {title}",
    "todos.notify.reopened": "{actor} 重新打开了 {title}",
    "todos.notify.dates": "{actor} 更改了 {title} 的截止时间",
    "todos.notify.reminder": "{title} 将于 {at} 到期",
  },
};

export const todos: ServerModule = {
  manifest: {
    id: "todos", version: "0.1.0", platform: PLATFORM_API, requires: [TODO_REPOSITORY, EVENTS],
    optional: [TIME, AUTHORIZATION, MEMBERSHIPS, NOTIFICATIONS, TASKS, CONFIGURATION, BUSY_TIME, DIRECTORY, SERVER_SKILLS],
    configuration: settings, events: Object.values(todoEvents),
  },
  start(_context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("todos", new URL("../skills/", import.meta.url));
    const time = services.find(TIME) ?? createTimeService();
    const tasks = services.find(TASKS);
    const configuration = services.find(CONFIGURATION);
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("todos", texts);
    const service = todoService({
      repository: services.get(TODO_REPOSITORY), events: services.get(EVENTS), time,
      ...(services.find(AUTHORIZATION) ? { authorization: services.find(AUTHORIZATION)! } : {}),
      ...(services.find(MEMBERSHIPS) ? { memberships: services.find(MEMBERSHIPS)! } : {}),
      ...(notifications ? { notifications } : {}),
      ...(tasks ? {
        // A reminder waits as a task until its lead before the due time; once there it asks whether the to-do is still due then.
        schedule: async (context, item, dueAt) => {
          const minutes = (await configuration?.value<number>("todos.reminderMinutes", placesOf(context.workspace, context.actor.id))) ?? DEFAULT_REMINDER_MINUTES;
          await tasks.enqueue("todos.reminder.send", { item, at: dueAt }, context, { runAfter: dueAt - minutes * 60_000, idempotencyKey: `todos.reminder:${item}:${dueAt}`, priority: "batch" });
        },
      } : {}),
    });
    if (tasks) {
      tasks.defineQueue({ name: "todos.reminders", concurrency: 4, timeoutMs: 30_000, maxWaiting: 100_000, maxWaitingPerOrganization: 20_000, organizationShare: 2 });
      tasks.define({
        kind: "todos.reminder.send", queue: "todos.reminders", description: "Reminds a to-do's owner of its due time, if it is still open and still due then.",
        run: (input: { item: string; at: number }, run) => service.remind(input, run.context),
      });
    }
    services.find(BUSY_TIME)?.register(service.busy);
    services.find(DIRECTORY)?.registerPlaces(service.places);
    return { capabilities: service.capabilities };
  },
};
