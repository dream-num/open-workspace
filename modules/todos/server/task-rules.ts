import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { instantSchema } from "@open-workspace/core/localization";
import { addDays, epochMilliseconds, icalendarDstPolicy, instant, weekDayOf, type ITimeService } from "@open-workspace/intl/time";
import type { PersonalTaskRules, PersonalTodoAgent } from "@open-workspace/server-core/agent-runs";
import { agentCall } from "@open-workspace/server-core/agents";
import type { BusyTime } from "@open-workspace/server-core/busy";
import type { MeetingActionProposal } from "@open-workspace/server-core/call-permissions";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { todoEvents, todoOperations } from "./definitions.ts";
import type { TaskRule, TaskRuleChange, TodoRecord, TodoRepository } from "./repository.ts";

const choices = "todos.personalTaskRules", limit = "todos.allowPersonalTaskRules";
export const taskRuleSettings: ConfigDefinition[] = [
  { key: choices, version: 1, type: "list", default: [], scopes: ["user"], effect: "live", label: "My automatic task rules",
    description: "Your choices to plan due tasks in working hours or confirm dated actions from meetings you organized." },
  { key: limit, version: 1, type: "list", default: ["weeklyPlan", "organizedMeeting"], scopes: ["organization", "group"], narrows: true, effect: "live",
    label: "Permitted personal task rules", description: "Which planning or meeting-confirmation rules employees may choose for their own tasks." },
];
const names: TaskRule[] = ["weeklyPlan", "organizedMeeting"];
const bool = { type: "boolean" } as const, version = { type: "integer", minimum: 0 } as const;
const id = { type: "string", minLength: 1, maxLength: 200 } as const, rule = { type: "string", enum: names } as const;
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, properties, required } as const);
const ruleList = { type: "array", uniqueItems: true, maxItems: 2, items: rule } as const;
const settingsSchema = object({ enabled: ruleList, allowed: ruleList, version });
const proposalSchema = object({ item: id, expectedVersion: version, rule, start: instantSchema, end: instantSchema }, ["item", "expectedVersion", "rule"]);
const base = { module: "todos", version: 1, channels: ["http", "mcp", "cli"], leftOut: { automation: "Only the employee may choose, accept or undo their own task rules." }, execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;
const read = [{ act: "read", resource: "todos.todo" }], edit = [{ act: "edit", resource: "todos.todo", target: "item" }];
const stale = () => new WorkspaceError("conflict", "The task, rule or opening changed. Review its current suggestion.");
type Proposal = { item: string; expectedVersion: number; rule: TaskRule; start?: string; end?: string };
function employee(ctx: ExecutionContext) {
  if (ctx.actor.kind !== "person" || ctx.role === "guest" || agentCall(ctx) || ctx.delegation || ctx.flowStep || ctx.taskId || ctx.channel === "automation")
    throw new WorkspaceError("forbidden", "Only the employee can choose, accept or undo their personal task rules.");
}

export function personalTaskRules(options: {
  repository: TodoRepository; time: ITimeService; events: Events; configuration: ConfigurationService;
  registry: CapabilityRegistry; busy?: BusyTime; agent(): PersonalTodoAgent | undefined;
  enabled(context: ExecutionContext): Promise<boolean>;
  checkEdit(ctx: ExecutionContext, record: TodoRecord): Promise<void>;
  currentAction(ctx: ExecutionContext, summary: string, item: string): Promise<MeetingActionProposal | undefined>;
}): { capabilities: Capability[]; worker: PersonalTaskRules } {
  const { repository, registry, time, configuration } = options;
  async function settings(ctx: ExecutionContext) {
    const at = placesOf(ctx.workspace, ctx.actor.id);
    const own = await configuration.stored(choices, "user", at), ceiling = await configuration.value<string[]>(limit, at);
    return { enabled: names.filter(x => Array.isArray(own.value) && own.value.includes(x)), allowed: names.filter(x => ceiling?.includes(x)), version: own.version };
  }
  const now = () => epochMilliseconds(time.now());
  function deadline(record: TodoRecord, zone: string) {
    const due = record.due!;
    return epochMilliseconds("time" in due ? time.toInstant(`${due.date}T${due.time}`, due.timeZone, icalendarDstPolicy).instant! : time.dayBounds(due.date, zone).end);
  }
  function candidate(ctx: ExecutionContext, item: TodoRecord): TaskRule | undefined {
    if (item.owner !== ctx.actor.id || item.assignedTo || item.parent || !item.due) return;
    if (item.state === "pending") {
      const proof = item.meetingProposal;
      if (proof && !proof.changed && !proof.confirmed && item.source?.type === "minutes.summary" &&
        (proof.organizer ?? (item.createdBy.kind === "person" ? item.createdBy.id : undefined)) === item.owner &&
        proof.owner === item.owner && proof.due === item.due.date && !("time" in item.due) && proof.title === item.title) return "organizedMeeting";
    }
    if (item.state !== "open" || item.planned && (!item.ruleChanges?.some(x => x.rule === "weeklyPlan") || (item.plannedFrom ?? 0) <= now())) return;
    return "weeklyPlan";
  }
  async function currentMeeting(ctx: ExecutionContext, item: TodoRecord) {
    try {
      const action = await options.currentAction(ctx, item.source!.id, item.id);
      return !!action && (action.owner ?? ctx.actor.id) === item.owner && action.due === item.due?.date &&
        action.title.trim().slice(0, 1024) === item.title && String(action.item) === item.source!.anchor?.id;
    } catch (error) {
      if (isWorkspaceError(error) && ["conflict", "not_found", "forbidden", "not_enabled"].includes(error.code)) return false;
      throw error;
    }
  }
  async function directlyAllowed(acting: ExecutionContext, kind: TaskRule) {
    const source = { id: kind === "weeklyPlan" ? "calendar.scheduling.personal" : "minutes.summary.get", effect: "none" as const };
    const operation = kind === "weeklyPlan" ? todoOperations.scheduleItem : todoOperations.confirmItem;
    for (const capability of [todoOperations.getItem, source, operation]) {
      if ((await registry.agentDecision(acting, capability)).decision !== "allowed") return false;
    }
    return true;
  }
  async function permitted(acting: ExecutionContext, item: TodoRecord, kind: TaskRule) {
    if (acting.actor.agent && !await directlyAllowed(acting, kind)) return false;
    const input = { item: item.id };
    if ((await registry.check("todos.item.get", input, acting)).refusal) return false;
    try {
      await options.checkEdit(acting, item);
      if (kind === "organizedMeeting") {
        if ((await registry.check("todos.item.confirm", input, acting)).refusal) return false;
        return currentMeeting(acting, item);
      } else if ((await registry.check("calendar.scheduling.personal", { date: time.today(acting.localization!.timeZone), durationMinutes: 30 }, acting)).refusal) return false;
    } catch (error) {
      if (isWorkspaceError(error) && ["forbidden", "not_found", "not_enabled", "not_configured"].includes(error.code)) return false;
      throw error;
    }
    return true;
  }
  async function suggest(ctx: ExecutionContext, item: TodoRecord, kind: TaskRule, preferred?: Proposal): Promise<Proposal | undefined> {
    const offer = { item: item.id, expectedVersion: item.version, rule: kind };
    if (kind === "organizedMeeting") return offer;
    const zone = ctx.localization?.timeZone;
    if (!zone || !options.busy?.taskOpenings) return;
    const today = time.today(zone), first = ctx.localization!.firstDayOfWeek;
    const nextWeek = addDays(today, 7 - (weekDayOf(today) - first + 7) % 7);
    const from = now(), to = deadline(item, zone), weekEnd = epochMilliseconds(time.dayBounds(nextWeek, zone).start);
    if (to <= from || to > weekEnd || to === weekEnd && "time" in item.due!) return;
    const duration = item.plannedFrom !== undefined && item.plannedTo !== undefined ? item.plannedTo - item.plannedFrom : 30 * 60_000;
    const openings = (from: number, to: number) => options.busy!.taskOpenings!(ctx, { from, to, zone, item: item.id, duration });
    async function fits(start: number, end: number) {
      if (start < from || end > to || end - start !== duration) return false;
      return (await openings(start, end))?.some(([a, b]) => a <= start && end <= b);
    }
    if (item.plannedFrom !== undefined && item.plannedTo !== undefined) {
      const stillFits = await fits(item.plannedFrom, item.plannedTo);
      if (stillFits !== false) return;
    }
    if (preferred) {
      if (preferred.start && preferred.end && await fits(Date.parse(preferred.start), Date.parse(preferred.end))) return preferred;
      return;
    }
    for (let date = today; date < nextWeek; date = addDays(date, 1)) {
      const day = time.dayBounds(date, zone), start = Math.max(from, epochMilliseconds(day.start)), end = Math.min(to, epochMilliseconds(day.end));
      if (end <= start) break;
      const spans = await openings(start, end);
      if (!spans) return;
      if (spans.length) return { ...offer, start: instant(spans[0][0]), end: instant(spans[0][0] + duration) };
    }
  }
  async function apply(ctx: ExecutionContext, acting: ExecutionContext, record: TodoRecord, proposed: Proposal, automatic: boolean) {
    if (!acting.actor.agent || acting.actor.id !== ctx.actor.id || acting.workspace !== ctx.workspace || !await permitted(acting, record, proposed.rule)) return false;
    if (proposed.rule === "weeklyPlan") {
      const zone = acting.localization!.timeZone;
      const fields = { item: record.id, start: time.toLocal(proposed.start!, zone), end: time.toLocal(proposed.end!, zone), timeZone: zone };
      if ((await registry.check("todos.item.schedule", fields, acting)).refusal) return false;
    }
    return repository.proposeAtomically(async store => {
      const current = await store.todo(ctx.workspace, record.id);
      if (!current || current.version !== proposed.expectedVersion || candidate(ctx, current) !== proposed.rule || !await options.enabled(ctx)) return false;
      // The registry's read-only check can recognize an already-spent receipt. A standing task rule
      // only acts under direct permission and must never reuse or consume a one-time approval.
      if (!await directlyAllowed(acting, proposed.rule)) return false;
      const config = await settings(ctx);
      if (!config.allowed.includes(proposed.rule) || automatic && (!config.enabled.includes(proposed.rule) || current.heldRules?.includes(proposed.rule))) return false;
      const offer = await suggest(acting, current, proposed.rule, proposed);
      if (!offer) return false;
      if (offer.rule === "organizedMeeting" && !await currentMeeting(acting, current)) return false;
      const at = now(), change: TaskRuleChange = { rule: offer.rule, agent: { id: acting.actor.agent!.id, name: acting.actor.agent!.name }, at };
      const next: TodoRecord = { ...current, ruleChanges: [...(current.ruleChanges ?? []), change], heldRules: current.heldRules?.filter(rule => rule !== offer.rule), version: current.version + 1, updatedAt: at };
      if (offer.rule === "weeklyPlan") {
        const zone = acting.localization!.timeZone;
        if (current.planned && current.plannedFrom !== undefined && current.plannedTo !== undefined) change.previous = { planned: current.planned, from: current.plannedFrom, to: current.plannedTo };
        next.planned = { start: time.toLocal(offer.start!, zone), end: time.toLocal(offer.end!, zone), timeZone: zone };
        next.plannedFrom = Date.parse(offer.start!); next.plannedTo = Date.parse(offer.end!);
      } else {
        next.state = "open"; next.meetingProposal = { ...current.meetingProposal!, confirmed: true };
      }
      await store.putTodo(next);
      await options.events.publish(acting, offer.rule === "weeklyPlan" ? todoEvents.scheduled.type : todoEvents.confirmed.type, { item: next.id, list: next.list }, { subject: next.id });
      return true;
    });
  }
  async function own(ctx: ExecutionContext, item: string) {
    const record = await repository.todo(ctx.workspace, item);
    if (!record || record.owner !== ctx.actor.id || record.assignedTo) throw new WorkspaceError("not_found", "No such task of yours.");
    return record;
  }
  const worker: PersonalTaskRules = {
    owner: async (workspace, item) => (await repository.todo(workspace, item))?.owner,
    async enabled(ctx) {
      if (!await options.enabled(ctx)) return false;
      const state = await settings(ctx);
      return state.enabled.some(rule => state.allowed.includes(rule));
    },
    async run(ctx, acting) {
      if (!acting.localization || !await worker.enabled(ctx)) return;
      const state = await settings(ctx), zone = acting.localization.timeZone;
      const tasks = (await repository.owned(ctx.workspace, ctx.actor.id)).filter(x => x.due)
        .sort((a, b) => deadline(a, zone) - deadline(b, zone) || a.id.localeCompare(b.id));
      for (const item of tasks) {
        const kind = candidate(ctx, item);
        if (!kind || !state.enabled.includes(kind) || !state.allowed.includes(kind) || item.heldRules?.includes(kind) || !await permitted(acting, item, kind)) continue;
        const proposal = await suggest(acting, item, kind);
        if (proposal) await apply(ctx, acting, item, proposal, true);
      }
    },
  };
  return { worker, capabilities: [
    { definition: { ...query, id: "todos.rules.settings", acts: read, description: "Read your own task rule choices, their revision and the effective administrative ceiling. Every rule starts manual.", input: object({}), output: settingsSchema },
      run: (_, ctx) => { employee(ctx); return settings(ctx); } },
    { definition: { ...command, id: "todos.rules.configure", acts: [{ act: "edit", resource: "todos.todo" }], description: "Enable or disable specific rules for your own tasks. Other employees keep their choices.",
      input: object({ enabled: ruleList, expectedVersion: version }), output: settingsSchema },
      async run(input, ctx) {
        employee(ctx);
        const current = await settings(ctx), selected = input.enabled as TaskRule[];
        if (selected.some(x => !current.allowed.includes(x) && !current.enabled.includes(x))) throw new WorkspaceError("forbidden", "An administrator disabled this task rule.");
        if (selected.some(x => !current.enabled.includes(x))) await registry.execute("copilot.agent.get", {}, ctx);
        await configuration.change(choices, "user", placesOf(ctx.workspace, ctx.actor.id), { value: selected, expectedVersion: Number(input.expectedVersion), actor: ctx.actor.id,
          afterWrite: async () => { await options.events.publish(ctx, todoEvents.rulesConfigured.type, { person: ctx.actor.id }, { subject: ctx.actor.id }); } }, ctx);
        return settings(ctx);
      } },
    { definition: { ...query, id: "todos.rules.suggest", acts: read, description: "Preview a working-time block or a matching meeting confirmation for your own task. Preview keeps the task unchanged.",
      input: object({ item: id }), output: object({ proposal: proposalSchema }, []) },
      async run(input, ctx) {
        employee(ctx);
        const item = await own(ctx, String(input.item)), kind = candidate(ctx, item);
        if (!kind || !(await settings(ctx)).allowed.includes(kind) || !await permitted(ctx, item, kind)) return {};
        const proposal = await suggest(ctx, item, kind);
        return proposal ? { proposal } : {};
      } },
    { definition: { ...command, id: "todos.rules.accept", acts: edit, description: "Accept this exact suggestion once. Rechecks the opening, version, source and your agent's current permissions.",
      input: proposalSchema, output: object({ applied: bool }) },
      async run(input, ctx) {
        employee(ctx);
        const proposal = input as Proposal, item = await own(ctx, proposal.item);
        const acting = await options.agent()?.forTaskRules?.(ctx);
        if (!acting) throw new WorkspaceError("not_configured", "Your personal agent is unavailable.");
        if (proposal.rule === "weeklyPlan" && (!proposal.start || !proposal.end) || !await apply(ctx, acting, item, proposal, false)) throw stale();
        return { applied: true };
      } },
    { definition: { ...command, id: "todos.rules.undo", acts: edit, description: "Undo the latest agent rule change on your own task. The automatic rule leaves this task alone afterwards.",
      input: object({ item: id, expectedVersion: version, rule }, ["item", "expectedVersion"]), output: object({ undone: bool }) },
      async run(input, ctx) {
        employee(ctx);
        await repository.atomically(async store => {
          const item = await store.todo(ctx.workspace, String(input.item));
          if (!item || item.owner !== ctx.actor.id || item.assignedTo) throw new WorkspaceError("not_found", "No such task of yours.");
          const changes = item.ruleChanges ?? [];
          const index = input.rule ? changes.findLastIndex(x => x.rule === input.rule) : changes.length - 1;
          const change = changes[index];
          if (!change || item.version !== input.expectedVersion || item.state !== "open" || (change.rule === "organizedMeeting" && item.agentWork)) throw stale();
          const next: TodoRecord = { ...item, ruleChanges: changes.filter((_, i) => i !== index), heldRules: [...new Set([...(item.heldRules ?? []), change.rule])], version: item.version + 1, updatedAt: now() };
          let plan = change.rule === "weeklyPlan" ? change : undefined;
          if (change.rule === "organizedMeeting") {
            next.state = "pending"; next.meetingProposal = { ...item.meetingProposal!, confirmed: false };
            // A confirmed task may already have been planned. Restore the state before that dependent planning.
            plan = changes.slice(index + 1).find(x => x.rule === "weeklyPlan");
            if (plan) next.ruleChanges = changes.slice(0, index);
          }
          if (plan?.previous) { next.planned = plan.previous.planned; next.plannedFrom = plan.previous.from; next.plannedTo = plan.previous.to; }
          else if (plan) { delete next.planned; delete next.plannedFrom; delete next.plannedTo; }
          await store.putTodo(next);
          await options.events.publish(ctx, todoEvents.changed.type, { item: next.id, list: next.list, fields: [change.rule === "weeklyPlan" ? "planned" : "state", "ruleChanges"] }, { subject: next.id });
        });
        return { undone: true };
      } },
  ] };
}
