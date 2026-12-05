import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MeetingTodos } from "@open-workspace/server-core/call-permissions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { TODO, todoEvents } from "./definitions.ts";
import { primaryList, PRIMARY_TITLE, type TodoCreator, type TodoListRecord, type TodoRecord, type TodoRepository, type TodoStore } from "./repository.ts";

export function meetingTodos(options: {
  repository: TodoRepository; memberships?: Memberships; events: Events; notifications?: Notifications; now(): number;
  dueAt?(due: TodoRecord["due"]): number | undefined;
  canRead(context: ExecutionContext, id: string): Promise<boolean>;
  creatorOf(context: ExecutionContext): TodoCreator;
  keptList(store: TodoStore, list: TodoListRecord): Promise<TodoListRecord>;
  positionIn(store: TodoStore, record: Pick<TodoRecord, "workspace" | "list" | "owner">): Promise<number>;
}): Pick<MeetingTodos, "propose" | "visible" | "status"> {
  const { repository, memberships, events } = options;
  return {
    async status(workspace, id) {
      const row = await repository.todo(workspace, id);
      if (!row) return undefined;
      const dueAt = options.dueAt?.(row.due);
      return {
        id: row.id,
        owner: row.assignedTo ?? row.owner,
        title: row.title,
        state: row.state,
        ...(row.due ? { dueDate: row.due.date } : {}),
        ...(dueAt !== undefined ? { dueAt } : {}),
      };
    },
    async visible(context, ids) {
      const visible = new Set<string>();
      for (const id of ids) if (await options.canRead(context, id)) visible.add(id);
      return visible;
    },
    propose(context, summary, source) {
      return repository.proposeAtomically(async store => {
        const actions = await source();
        const { workspace } = context, organizer = context.actor.id;
        const roles = await memberships?.roles?.(workspace, [...new Set([organizer, ...actions.flatMap(action => action.owner ?? [])])]);
        if (!roles?.has(organizer) || roles.get(organizer) === "guest") throw new WorkspaceError("forbidden", "Only a current meeting organizer can propose these tasks.");
        for (const action of actions) {
          const previous = await store.todo(workspace, action.id);
          if (previous && (previous.state !== "pending" || !previous.meetingProposal || previous.meetingProposal.confirmed)) continue;
          const owner = action.owner && roles.has(action.owner) && roles.get(action.owner) !== "guest" ? action.owner : organizer;
          const title = action.title.trim().slice(0, 1024);
          const due = action.due as NonNullable<TodoRecord["due"]>["date"] | undefined;
          const accepted = Boolean(action.acceptedInMeeting);
          const proposal = { owner, organizer, title, ...(due && { due }), ...(accepted && { acceptedInMeeting: true }) };
          const link = { type: "minutes.summary", id: summary, anchor: { kind: "action", id: String(action.item), at: action.at } };
          const old = previous?.meetingProposal;
          const changed = !!old && (old.title !== title || old.owner !== owner || old.due !== due);
          const acceptedChanged = !!old && Boolean(old.acceptedInMeeting) !== accepted;
          if (previous && !changed && !acceptedChanged && previous.source?.id === summary && previous.source.anchor?.id === link.anchor.id) continue;
          const stamp = options.now();
          // A transfer in Tasks is an employee's decision; corrections to the minutes do not undo it.
          const holder = previous && (previous.assignedTo || previous.owner !== old?.owner) ? previous.owner : owner;
          const list = primaryList(holder);
          if (!await store.list(workspace, list)) await options.keptList(store, { id: list, workspace, owner: holder, title: PRIMARY_TITLE, primary: true, version: 0, createdAt: 0, updatedAt: 0 });
          const record: TodoRecord = previous ? { ...previous, source: link, meetingProposal: { ...proposal, changed: changed || old?.changed },
            updatedAt: stamp, version: previous.version + 1 } : {
            id: action.id, workspace, owner: holder, list, title, source: link, meetingProposal: proposal, state: "pending", busy: true, starred: false,
            membersCanEdit: false, related: holder === organizer ? [] : [organizer], createdBy: options.creatorOf(context),
            position: await options.positionIn(store, { workspace, owner: holder, list }), version: 1, createdAt: stamp, updatedAt: stamp,
          };
          if (record.owner !== holder) {
            record.owner = holder; record.list = list;
            record.position = await options.positionIn(store, record);
            record.related = [...new Set([...record.related, organizer])].filter(person => person !== holder);
          }
          if (!previous || previous.title === old?.title) record.title = title;
          if (!previous || (previous.due?.date === old?.due && !(previous.due && "time" in previous.due))) {
            if (due) record.due = { date: due }; else delete record.due;
          }
          await store.putTodo(record);
          if (previous) await events.publish(context, todoEvents.changed.type, { item: record.id, list: record.list, fields: ["source"] }, { subject: record.id });
          else await events.publish(context, todoEvents.created.type, { item: record.id, list: record.list, state: "pending", by: record.createdBy.kind }, { subject: record.id });
          if (!previous || previous.owner !== holder) await options.notifications?.notify(context, {
            recipients: [holder], includeActor: true, app: "todos", category: "assignment", key: `minutes:${record.id}:pending:${holder}`,
            resource: { type: TODO, id: record.id }, link: `/#/calendar/tasks/item/${record.id}`, title: { id: "todos.notify.proposed" },
          });
        }
        return actions.length;
      });
    },
  };
}
