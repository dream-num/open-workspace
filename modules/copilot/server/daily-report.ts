import { createHash } from "node:crypto";
import { AUTONOMY_RULE, dailyReportFrequencies, dailyReportSources, type DailyReportRule, type DailyReportSelection, type DailyReportView } from "@open-workspace/copilot-contracts";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { plainDateSchema, timeZoneSchema } from "@open-workspace/core/localization";
import { isWorkingDay } from "@open-workspace/intl/business";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { PersonalReportChat } from "@open-workspace/server-core/chat-posts";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { personalWork, requirePrivateChat, updatePersonalWork } from "./conversation.ts";
import { effectiveWorkingHours, localParts } from "./hours.ts";
import type { Policy } from "./policy.ts";
import type { CopilotRepository } from "./repository.ts";
import { secretaryTexts } from "./secretary-texts.ts";
import type { Work } from "./work.ts";

const text = { type: "string", minLength: 1, maxLength: 256 } as const;
const version = { type: "integer", minimum: 0 } as const;
const selection = { recipient: text, source: { enum: [...dailyReportSources] }, time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
  timeZone: timeZoneSchema, through: plainDateSchema };
const frequency = { type: "string", enum: [...dailyReportFrequencies], default: "daily", description: "Every day, or Calendar working days including holidays and exceptions. Defaults to every day." } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) => ({ type: "object" as const, additionalProperties: false, properties, required });
const view = object({ version, expired: { type: "boolean" }, rule: object({ ...selection, flow: text, revision: version, recipientName: text, frequency }, [...Object.keys(selection), "flow", "revision", "recipientName"]) }, ["version"]);
const own = { version: 1, module: "copilot", execution: "inline", channels: ["http", "cli"], openWorld: false, idempotent: true,
  leftOut: { mcp: "Only the employee may confirm or withdraw their recurring audience.", automation: "A Flow cannot authorize its own audience." } } as const;
const write = { ...own, kind: "command", effect: "write", requires: { scopes: ["write"] }, acts: [{ act: "edit", resource: "copilot.agent" }] } as const;
const conflict = () => new WorkspaceError("conflict", "The daily report rule changed. Review its current recipient and source.");
const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
type Options = { registry: CapabilityRegistry; repository: CopilotRepository; time: ITimeService; work: Work; policy: Policy; memberships?: Memberships;
  documents?: Documents; chat(): PersonalReportChat | undefined };

export function dailyReportCapabilities({ registry, repository, time, work, policy, memberships, documents, chat }: Options): Capability[] {
  const now = () => epochMilliseconds(time.now());
  const get = async (context: ExecutionContext): Promise<DailyReportView> => (await repository.work(context.workspace, context.actor.id))?.dailyReport ?? { version: 0 };
  const expired = (rule: DailyReportRule) => localParts(now(), rule.timeZone).date > rule.through;
  function person(context: ExecutionContext) {
    requirePrivateChat(context);
    if (context.delegation) throw new WorkspaceError("forbidden", "Only the employee can confirm or withdraw a daily report rule.");
  }
  async function recipient(context: ExecutionContext, id: string) {
    if (!memberships) throw new WorkspaceError("not_configured", "The organization directory is unavailable.");
    const member = (await memberships.of(id)).find(entry => entry.id === context.workspace);
    const [entry] = member && member.role !== "guest" && id !== context.actor.id ? await memberships.people(context.workspace, [id]) : [];
    if (!entry) throw new WorkspaceError("not_found", "Choose one other current employee in your organization.");
    return entry.name;
  }
  async function maySend(context: ExecutionContext) {
    const explanation = await policy.explain(context, "chat.message.send");
    // Personal consent is limited to this rule. Explicit user, group and organization restrictions still apply.
    return explanation.installed && explanation.rules.every(rule => rule.decision === "allowed" ||
      rule.key === AUTONOMY_RULE && rule.level === "default" && rule.value === "forMe");
  }
  async function set(context: ExecutionContext, expected: number, rule?: DailyReportRule) {
    return repository.atomically(async store => {
      const current = await personalWork(store, context, now());
      if ((current.dailyReport?.version ?? 0) !== expected) throw conflict();
      const next = { version: expected + 1, ...(rule && { rule }) };
      await updatePersonalWork(store, current, { dailyReport: next });
      return next;
    });
  }
  async function disarm(context: ExecutionContext, flow: string) {
    try { await registry.execute("automation.flow.turnoff", { id: flow }, context); }
    catch (error) {
      // A deleted or transferred Flow already lost its personal authority.
      if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled"].includes(error.code)) throw error;
    }
  }
  async function scheduledDay(context: ExecutionContext, rule: DailyReportRule, at: number) {
    if (rule.frequency !== "workingDays") return true;
    const hours = await effectiveWorkingHours(registry, context, at, true);
    const local = localParts(at, hours.source === "default" ? rule.timeZone : hours.timeZone);
    return hours.rules ? isWorkingDay(hours.rules, local.date) : hours.workingDays.includes(local.weekDay);
  }
  async function compose(context: ExecutionContext, rule: DailyReportRule, day: string, at: string) {
    const words = secretaryTexts(context.localization?.uiLocale);
    const from = time.dayBounds(day, rule.timeZone).start;
    let titles: string[];
    if (rule.source === "completedTasks") {
      const { items } = await registry.execute("todos.item.list", {}, context) as { items: { title: string; owner: { id: string }; assignedTo?: { id: string }; state: string; completedAt?: string }[] };
      titles = items.filter(item => (item.assignedTo ?? item.owner).id === context.actor.id && item.state === "done" && item.completedAt && item.completedAt >= from && item.completedAt <= at).map(item => item.title);
    } else if (from === at) {
      titles = [];
    } else {
      const calendars = await registry.execute("calendar.calendar.list", {}, context) as { id: string; owner: { id: string } }[];
      const mine = new Set(calendars.filter(calendar => calendar.owner.id === context.actor.id).map(calendar => calendar.id));
      const { occurrences } = await registry.execute("calendar.event.list", { from, to: at }, context) as { occurrences: { calendar: string; title: string; hidden?: boolean; response?: string }[] };
      titles = occurrences.filter(event => mine.has(event.calendar) && !event.hidden && event.response !== "declined").map(event => event.title);
    }
    return [words.daily + " · " + day, words[rule.source], ...titles.slice(0, 12).map(title => "• " + title.slice(0, 180)), ...(titles.length ? [] : [words.none])].join("\n");
  }
  async function confirm(input: DailyReportSelection & { expectedVersion: number }, context: ExecutionContext) {
    person(context);
    const previous = await get(context);
    if (previous.version !== input.expectedVersion) throw conflict();
    const name = await recipient(context, input.recipient);
    if (!await chat()?.available(context.workspace)) throw new WorkspaceError("not_configured", "The organization has no internal Chat available for daily reports.");
    if (!await maySend(context)) throw new WorkspaceError("forbidden", "The current agent policy does not allow this recurring Chat delivery.");
    try { time.dayBounds(input.through, input.timeZone); }
    catch { throw new WorkspaceError("invalid_input", "Choose a valid end date and IANA time zone."); }
    if (input.through < localParts(now(), input.timeZone).date) throw new WorkspaceError("invalid_input", "The daily report expires before today.");
    const sourceActor = await work.routineActor(context);
    const sourceAccess = await registry.check(input.source === "completedTasks" ? "todos.item.list" : "calendar.calendar.list", {}, sourceActor);
    if (sourceAccess.refusal) throw new WorkspaceError(sourceAccess.refusal.code, sourceAccess.refusal.message);
    const [hour, minute] = input.time.split(":").map(Number);
    const words = secretaryTexts(context.localization?.uiLocale);
    const definition = { document: { dsl: "1.0.0", namespace: "default", name: "personal-daily-report", version: "1.0.0", title: words.daily,
      metadata: { schedule: { timeZone: input.timeZone } } }, schedule: { cron: minute + " " + hour + " * * *" },
      do: [{ deliver: { call: "copilot.routine.daily:1@default", with: {} } }] };
    const made = await registry.execute("automation.flow.create", { definition }, context) as { id: string; draftRevision: number };
    const rule = { recipient: input.recipient, recipientName: name, source: input.source, frequency: input.frequency ?? "daily", time: input.time, timeZone: input.timeZone, through: input.through, flow: made.id, revision: made.draftRevision };
    try {
      await registry.execute("automation.flow.turnon", { id: made.id, revision: rule.revision }, context);
      await set(context, previous.version, rule);
    } catch (error) {
      await disarm(context, made.id);
      throw error;
    }
    if (previous.rule) await disarm(context, previous.rule.flow);
    return { version: previous.version + 1, rule };
  }
  async function deliver(context: ExecutionContext) {
    const step = context.flowStep, tick = step?.scheduled, saved = await get(context), rule = saved.rule;
    if (!rule || !tick || context.actor.kind !== "person" || context.actor.agent || context.delegation || step.file !== rule.flow || tick.revision !== rule.revision) return { delivered: false };
    const local = localParts(Date.parse(tick.at), rule.timeZone), [h, m] = rule.time.split(":").map(Number);
    if (expired(rule) || local.date !== localParts(now(), rule.timeZone).date || local.minute !== h * 60 + m || Date.parse(tick.at) > now()) return { delivered: false };
    const delivery = hash([context.workspace, context.actor.id, local.date]), id = "daily-report-" + delivery.slice(0, 48);
    if (await repository.activity(context.workspace, delivery)) return { delivered: true };
    const sourceContext = { ...context, flowStep: undefined, channel: "mcp" as const };
    if (!await scheduledDay(sourceContext, rule, Date.parse(tick.at))) return { delivered: false };
    const check = async () => {
      const file = await documents?.metadata?.(callerOf(sourceContext), rule.flow);
      const active = await registry.execute("automation.flow.get", { id: rule.flow }, sourceContext) as { activeRevision?: number; enabled: boolean; enabledBy?: { id: string }; service?: unknown };
      if (!file?.mine || file.driveId || !active.enabled || active.service || active.enabledBy?.id !== context.actor.id || active.activeRevision !== rule.revision ||
          (await get(context)).version !== saved.version || expired(rule) || await work.idle(sourceContext) || !await maySend(sourceContext)) throw conflict();
      await recipient(context, rule.recipient);
    };
    await check();
    const sender = await work.routineActor(sourceContext, context.correlationId);
    const profile = await repository.agent(context.workspace, context.actor.id);
    const target = chat();
    if (!target || !profile) return { delivered: false };
    const body = await compose(sender, rule, local.date, tick.at);
    const sent = await target.send(sender, { id, text: body, recipient: rule.recipient, face: profile.face }, async () => {
      await check();
      if (!await scheduledDay(sourceContext, rule, Date.parse(tick.at)) || await compose(sender, rule, local.date, tick.at) !== body) throw conflict();
    });
    const words = secretaryTexts(context.localization?.uiLocale);
    await work.record(sourceContext, { capability: "chat.message.send", effect: "write", outcome: "done", title: words.daily + " · " + rule.recipientName,
      source: { kind: "routine", id: rule.flow, name: words.daily }, rule: { key: "copilot.dailyreport." + saved.version, level: "user" },
      reason: [rule.recipientName, words[rule.source], words[rule.frequency === "workingDays" ? "workingDays" : "everyDay"], rule.time, rule.timeZone, rule.through].join(" · "),
      resource: { workspace: context.workspace, type: "chat.conversation", id: sent.conversation } }, { task: delivery, firstHour: false });
    return { delivered: true };
  }
  return [
    { definition: { ...own, id: "copilot.dailyreport.get", kind: "query", effect: "none", requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Read your own confirmed daily report recipient, selected source, local schedule, expiry and version.", input: object({}), output: view },
      async run(_, context) { person(context); const state = await get(context); return { ...state, ...(state.rule && { expired: expired(state.rule) }) }; } },
    { definition: { ...write, id: "copilot.dailyreport.confirm", description: "Personally confirm a daily direct Chat to one named coworker, from one source, at a local time until the selected date. Changing any field requires a new confirmation.",
      input: object({ ...selection, frequency, expectedVersion: version }, [...Object.keys(selection), "expectedVersion"]), output: view }, run: (input, context) => confirm(input as unknown as DailyReportSelection & { expectedVersion: number }, context) },
    { definition: { ...write, id: "copilot.dailyreport.revoke", description: "Withdraw this version of your own daily report rule and turn off its personal schedule.", input: object({ expectedVersion: version }), output: view },
      async run(input, context) { person(context); const previous = await get(context); if (!previous.rule || previous.version !== input.expectedVersion) throw conflict();
        const next = await set(context, previous.version); await disarm(context, previous.rule.flow); return next; } },
    { definition: { ...write, id: "copilot.routine.daily", channels: ["automation"], leftOut: { http: "Use your confirmed personal schedule.", cli: "Use your confirmed personal schedule.", mcp: "Use your confirmed personal schedule." },
      description: "Deliver the confirmed daily report in a private direct Chat at its active personal schedule. Flow steps cannot supply a recipient, a source or a message.",
      acts: [{ act: "post", resource: "chat.conversation", reaches: ["people"] }], input: object({}), output: object({ delivered: { type: "boolean" } }) },
      availability: async context => await chat()?.available(context.workspace) ? { state: "ready" } : { state: "not_configured", reason: "Connect internal Chat to deliver daily reports." },
      run: (_, context) => deliver(context) },
  ];
}
