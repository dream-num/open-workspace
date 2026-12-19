import type { ExecutionContext } from "@open-workspace/core/context";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import type { ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { PERSONAL_TASK_RULES, PERSONAL_TODO_AGENT } from "@open-workspace/server-core/agent-runs";
import { PROJECT_IDENTITY_PORT } from "@open-workspace/server-core/projects";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { BUSY_TIME } from "@open-workspace/server-core/busy";
import { MEETING_MINUTES_SOURCE, MEETING_TODOS } from "@open-workspace/server-core/call-permissions";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { DIRECTORY } from "@open-workspace/server-core/directory";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { LEARNING_CAPTURE } from "@open-workspace/server-core/learning";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { SPACE_TODOS } from "@open-workspace/server-core/space-todos";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { APPROVAL_TODOS_PORT } from "@open-workspace/server-core/approvals";
import settingsZhCN from "./settings.zh-CN.ts";
import { primaryList, PRIMARY_TITLE } from "./repository.ts";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { TODO, todoEvents } from "./definitions.ts";
import { todoKnowledge } from "./knowledge.ts";
import { personalTaskRules, taskRuleSettings } from "./task-rules.ts";
import { todoAgentWork } from "./agent-work.ts";
import { TODO_REPOSITORY } from "./repository.ts";
import { DEFAULT_REMINDER_MINUTES, todoService } from "./service.ts";

/*
 * To-dos (L2; decision 0029): lists, to-dos with a source, a due date with or without a time and a planned time,
 * repeating to-dos, steps, related members and assigning, served over HTTP, MCP, the command line and flows, each
 * change a declared event. The calendar draws them from these capabilities and counts their planned blocks as busy
 * through BUSY_TIME; the page's Tasks view is the calendar's, behind its switch (CAL-001).
 *
 * The minutes port proposes cited actions in the owner's pending list. L4 lets a person's Workspace Agent work
 * through the same capabilities, which already hold an agent to its own rules.
 */

const settings: ConfigDefinition[] = [...taskRuleSettings, {
  key: "todos.reminderMinutes", version: 1, type: "integer", label: "Reminder before a due time",
  description: "How many minutes before a to-do's due time its owner is reminded, as Google Calendar's default notification is 30 minutes before. 0 reminds at the due time.",
  default: DEFAULT_REMINDER_MINUTES, minimum: 0, maximum: 10080, scopes: ["organization", "user"], effect: "live",
}];

/** What the module tells people, rendered for each reader in their language (K3). */
const texts = {
  "en-US": {
    "todos.notify.proposed": "A meeting action is waiting for your confirmation",
    "todos.notify.spaceProposed": "Confirm to-do: {title}",
    "todos.notify.draft": "{agent} prepared {title} for your review",
    "todos.notify.assigned": "{actor} gave you a task: {title}",
    "todos.notify.done": "{actor} finished {title}",
    "todos.notify.reopened": "{actor} opened {title} again",
    "todos.notify.dates": "{actor} changed when {title} is due",
    "todos.notify.reminder": "{title} is due at {at}",
    "todos.notify.dueToday": "Task due today: {title}",
    "todos.notify.overdue": "Task overdue: {title} (due {date})",
  },
  "zh-CN": {
    "todos.notify.proposed": "有一条会议行动项等你确认",
    "todos.notify.spaceProposed": "请确认待办：{title}",
    "todos.notify.draft": "{agent}已准备好「{title}」的草稿，请验收",
    "todos.notify.assigned": "{actor} 给您分配了任务：{title}",
    "todos.notify.done": "{actor} 完成了 {title}",
    "todos.notify.reopened": "{actor} 重新打开了 {title}",
    "todos.notify.dates": "{actor} 更改了 {title} 的截止时间",
    "todos.notify.reminder": "{title} 将于 {at} 到期",
    "todos.notify.dueToday": "今日到期任务：{title}",
    "todos.notify.overdue": "已逾期任务：{title}（截止 {date}）",
  },
};

export const todoResourceLinks: ResourceLinkDeclaration = {
  module: "todos",
  patterns: [
    "#/tasks/item/:task",
    "#/tasks?task=:task",
    "#/tasks/:task",
    "#/calendar/tasks/item/:task",
    "#/calendar/tasks?task=:task",
    "#/calendar/tasks/:task",
    "#/todos/:task",
  ],
  types: [TODO],
  idParam: "task",
};

export const todos: ServerModule = {
  manifest: {
    knowledge: { bindings: [{ type: "Todo", resource: "todos.item", events: ["todos.item.created", "todos.item.assigned", "todos.item.completed", "todos.item.reopened"] }] },
    id: "todos", version: "0.1.0", platform: PLATFORM_API, requires: [TODO_REPOSITORY, EVENTS],
    provides: [MEETING_TODOS, PERSONAL_TASK_RULES, SPACE_TODOS, APPROVAL_TODOS_PORT], optional: [{ ...PROJECT_IDENTITY_PORT, lookup: "on-use" }, PASSAGE_SOURCES, TIME, AUTHORIZATION, CAPABILITIES, MEMBERSHIPS, LOCALIZATION, NOTIFICATIONS, TASKS, CONFIGURATION, BUSY_TIME, DIRECTORY, SERVER_SKILLS, PERSONAL_TODO_AGENT, RESOURCE_LINKS, { ...MEETING_MINUTES_SOURCE, lookup: "on-use" }, { ...LEARNING_CAPTURE, lookup: "on-use" }],
    resourceLinks: [todoResourceLinks],
    configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events: Object.values(todoEvents),
    resourceRoles: [
      { resourceKind: "todos.list", label: "Task list", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "todos.todo", label: "Task item", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
    notificationResources: [{ app: "todos", type: TODO }],
    attentionKinds: [
      {
        id: "todos.task.due",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["todos.item.complete"],
        p0Criteria: "Task tied to a process or approval deadline expiring today or overdue.",
        description: "A task that is due today or overdue and awaiting completion.",
      },
      {
        id: "todos.task.assigned",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["todos.item.confirm", "todos.item.dismiss"],
        p0Criteria: "Urgent process task assigned with a same-day deadline.",
        description: "A task assigned to the caller waiting for confirmation.",
      },
      {
        id: "todos.task.proposed",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["todos.item.confirm", "todos.item.dismiss"],
        p0Criteria: "Never P0; suggested task from meetings or spaces.",
        description: "A proposed task waiting for confirmation before entering the caller's list.",
      },
      {
        id: "todos.task.updated",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; informational change notice on a shared task.",
        description: "Informational update when a shared task is finished, reopened, or rescheduled.",
      },
    ],
  },
  start(server, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("todos", new URL("../skills/", import.meta.url));
    const time = services.find(TIME) ?? createTimeService();
    const tasks = services.find(TASKS);
    const configuration = services.find(CONFIGURATION);
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("todos", texts);
    const registry = services.find(CAPABILITIES), memberships = services.find(MEMBERSHIPS);
    const agentWork = todoAgentWork({ repository: services.get(TODO_REPOSITORY), events: services.get(EVENTS), agent: () => services.find(PERSONAL_TODO_AGENT),
      enabled: workspace => server.isOn(workspace, { fresh: true }), now: () => epochMilliseconds(time.now()),
      ...(registry && { registry }), ...(memberships && { memberships }), ...(notifications && { notifications }), ...(tasks && { tasks }) });
    agentWork.define();
    const checkMinutes = async (context: ExecutionContext, id: string) => {
      const source = services.find(MEETING_MINUTES_SOURCE);
      if (!source?.checkRead) throw new WorkspaceError("not_configured", "Meeting minutes are unavailable.");
      await source.checkRead(context, id);
    };
    const rules = registry && configuration ? personalTaskRules({ repository: services.get(TODO_REPOSITORY), events: services.get(EVENTS), time, registry, configuration,
      busy: services.find(BUSY_TIME), agent: () => services.find(PERSONAL_TODO_AGENT),
      async enabled(context) {
        const role = (await memberships?.roles?.(context.workspace, [context.actor.id]))?.get(context.actor.id);
        return !!role && role !== "guest" && await server.isOn(context.workspace, { fresh: true });
      },
      currentAction: (context, summary, item) => services.find(MEETING_MINUTES_SOURCE)?.currentAction?.(context, summary, item) ?? Promise.resolve(undefined),
      async checkEdit(context, record) {
        if (context.actor.agent) {
          const authorization = services.find(AUTHORIZATION);
          if (!authorization) throw new WorkspaceError("not_configured", "Task authorization is unavailable.");
          await authorization.check(context, { workspace: context.workspace, type: "todos.item", id: record.id }, "edit");
        }
      },
    }) : undefined;
    services.provide(PERSONAL_TASK_RULES, rules?.worker ?? { enabled: async () => false, run: async () => {}, owner: async () => undefined });
    const service = todoService({
      projects: () => services.find(PROJECT_IDENTITY_PORT)?.schedules,
      repository: services.get(TODO_REPOSITORY), events: services.get(EVENTS), time, agentWork, checkMinutes,
      async canReadMessage(context, conversation, message, thread) {
        if (!registry) return false;
        const found = await registry.execute("chat.message.locate", { conversation, message, ...(thread && { thread }) }, context)
          .catch(() => undefined) as { conversation: string; thread: string; message: string } | undefined;
        return found?.conversation === "ok" && found.message === "ok" && (!thread || found.thread === "ok");
      },
      async taskCard(context, conversation, message, item) {
        const found = await registry?.execute("chat.message.get", { conversation, message }, context)
          .catch(() => undefined) as { thread?: string; links?: { ref: { type: string; id: string }; state: string }[] } | undefined;
        if (!found?.links?.some(link => link.state === "ok" && link.ref.type === "todos.item" && link.ref.id === item)) return undefined;
        return { id: message, ...(found.thread && { thread: found.thread }) };
      },
      async canReadMailbox(context, mailbox) {
        if (!registry) return false;
        const found = await registry.execute("mail.mailbox.list", {}, context)
          .catch(() => undefined) as { mailboxes?: { address: string; rights?: { read?: boolean } }[] } | undefined;
        return Boolean(found?.mailboxes?.some((entry) => entry.address === mailbox && entry.rights?.read !== false));
      },
      learningCapture: () => services.find(LEARNING_CAPTURE),
      ...(services.find(AUTHORIZATION) ? { authorization: services.find(AUTHORIZATION)! } : {}),
      ...(services.find(MEMBERSHIPS) ? { memberships: services.find(MEMBERSHIPS)! } : {}),
      ...(services.find(LOCALIZATION) ? { localization: services.find(LOCALIZATION)! } : {}),
      ...(notifications ? { notifications } : {}),
      ...(tasks ? {
        // A reminder waits as a task until its lead before the due time; once there it asks whether the to-do is still due then.
        schedule: async (context, item, dueAt) => {
          const minutes = (await configuration?.value<number>("todos.reminderMinutes", placesOf(context.workspace, context.actor.id))) ?? DEFAULT_REMINDER_MINUTES;
          await tasks.enqueue("todos.reminder.send", { item, at: dueAt }, context, { runAfter: dueAt - minutes * 60_000, idempotencyKey: `todos.reminder:${item}:${dueAt}`, priority: "batch" });
        },
      } : {}),
    });
    if (registry) services.find(PASSAGE_SOURCES)?.register(TODO, todoKnowledge(registry, services.get(TODO_REPOSITORY), service,
      workspace => server.isOn(workspace, { fresh: true }), services.find(AUTHORIZATION)));
    if (tasks) {
      tasks.defineQueue({ name: "todos.reminders", concurrency: 4, timeoutMs: 30_000, maxWaiting: 100_000, maxWaitingPerOrganization: 20_000, organizationShare: 2 });
      tasks.define({
        kind: "todos.reminder.send", queue: "todos.reminders", description: "Reminds a to-do's owner of its due time, if it is still open and still due then.",
        run: (input: { item: string; at: number }, run) => service.remind(input, run.context),
      });
    }
    services.provide(MEETING_TODOS, {
      enabled: context => server.isOn(context.workspace),
      async visible(context, ids) {
        if (!await server.isOn(context.workspace)) return new Set();
        const visible = await service.meetingTodos.visible(context, ids);
        if (context.delegation || context.actor.agent) {
          const registry = services.find(CAPABILITIES);
          for (const id of visible) if (!registry || (await registry.check("todos.item.get", { item: id }, context)).refusal) visible.delete(id);
        }
        return visible;
      },
      propose: (context, summary, source) => service.meetingTodos.propose(context, summary, async () => {
        if (!await server.isOn(context.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Tasks is turned off.");
        return source();
      }),
      status: async (workspace, id) => {
        if (!await server.isOn(workspace, { fresh: true })) return undefined;
        return service.meetingTodos.status?.(workspace, id);
      },
    });
    services.provide(SPACE_TODOS, {
      ...service.spaceTodos,
      async createFromSource(context, input) {
        if (!await server.isOn(context.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Tasks is turned off.");
        return service.spaceTodos.createFromSource!(context, input);
      },
    });
    services.provide(APPROVAL_TODOS_PORT, {
      async upsertApprovalTodo(context, input) {
        const todoRepo = services.get(TODO_REPOSITORY);
        const nowMs = epochMilliseconds(time.now());
        const listId = primaryList(input.assigneeId);
        const todoId = `approval:${input.approvalId}:${input.assigneeId}`;
        let previous: import("./repository.ts").TodoRecord | undefined;
        let saved: import("./repository.ts").TodoRecord | undefined;
        await todoRepo.atomically(async (store) => {
          const existingList = await store.list(context.workspace, listId);
          if (!existingList) {
            await store.putList({
              id: listId,
              workspace: context.workspace,
              owner: input.assigneeId,
              title: PRIMARY_TITLE,
              primary: true,
              version: 1,
              createdAt: nowMs,
              updatedAt: nowMs,
            });
          }
          const existing = await store.todo(context.workspace, todoId);
          previous = existing;
          const dueDate = input.dueAt ? new Date(input.dueAt).toISOString().slice(0, 10) : undefined;
          const next: import("./repository.ts").TodoRecord = {
            id: todoId,
            workspace: context.workspace,
            list: listId,
            owner: input.assigneeId,
            title: input.title.slice(0, 200),
            ...(input.notes ? { notes: input.notes.slice(0, 2000) } : {}),
            state: "open",
            ...(dueDate ? { due: { date: dueDate as import("@open-workspace/core/localization").PlainDate } } : {}),
            busy: false,
            starred: false,
            position: existing?.position ?? nowMs,
            related: [],
            membersCanEdit: false,
            source: { type: "approvals.request", id: input.approvalId },
            createdBy: { kind: "app", id: "approvals", name: "Approvals" },
            version: (existing?.version ?? 0) + 1,
            createdAt: existing?.createdAt ?? nowMs,
            updatedAt: nowMs,
          };
          saved = next;
          await store.putTodo(next);
        });
        if (saved) {
          await service.notifyDueAttention(context, previous, saved).catch(() => undefined);
        }
        return { todoId };
      },
      async completeApprovalTodo(workspace, assigneeId, approvalId) {
        const todoRepo = services.get(TODO_REPOSITORY);
        const todoId = `approval:${approvalId}:${assigneeId}`;
        const existing = await todoRepo.todo(workspace, todoId);
        if (!existing || existing.state === "done") return;
        const nowMs = epochMilliseconds(time.now());
        await todoRepo.putTodo({
          ...existing,
          state: "done",
          completedAt: nowMs,
          completedBy: assigneeId,
          version: existing.version + 1,
          updatedAt: nowMs,
        });
      },
    });
    services.find(BUSY_TIME)?.register(service.busy);
    services.find(DIRECTORY)?.registerPlaces(service.places);
    services.find(RESOURCE_LINKS)?.register({
      declaration: todoResourceLinks,
      resolve: (context, items) => service.resolveResourceLinks(context, items),
    });
    // Periodic Part T due-today/overdue sweep so tasks that roll past midnight surface in Attention automatically.
    const dueSweepTimer = server.config.worker !== "off" && notifications
      ? setInterval(() => { void service.sweepDueAttention().catch(() => undefined); }, 15 * 60_000)
      : undefined;
    dueSweepTimer?.unref();
    return {
      capabilities: [...service.capabilities, ...(rules?.capabilities ?? [])],
      close() {
        if (dueSweepTimer) clearInterval(dueSweepTimer);
      },
    };
  },
};
