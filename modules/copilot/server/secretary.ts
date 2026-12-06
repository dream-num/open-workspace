import { createHash } from "node:crypto";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { REQUEST_INPUT_MAX } from "@open-workspace/core/request";
import { addDays, epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { PendingChangesPort } from "@open-workspace/server-core/pending-changes";
import { personalAgentSession, requirePrivateChat } from "./conversation.ts";
import { effectiveWorkingHours, isWorking, localParts, nextWorking } from "./hours.ts";
import { currentFollowup, currentMail, extractFollowup, mailCandidates, type MailSource } from "./mail-followups.ts";
import type { CopilotRepository } from "./repository.ts";
import { weeklyReport, type ReportPeriod } from "./weekly-report.ts";
import { secretaryTexts } from "./secretary-texts.ts";
import { QUEUE, type Work } from "./work.ts";

const job = "copilot.routine.prepare";
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const ownKey = (context: ExecutionContext, ...parts: string[]) => digest([context.workspace, context.actor.id, ...parts]);
type Input = { key: string; flow: string; revision: number } & ({ kind: "weekly"; period: ReportPeriod } | { kind: "mail"; source: MailSource });
const base = { version: 1, module: "copilot", execution: "inline", kind: "command", effect: "write", idempotent: true, openWorld: false, requires: { scopes: ["write"] } } as const;
const scheduled = { ...base, channels: ["automation"], leftOut: { http: "Choose a personal schedule in Flows.", mcp: "Choose a personal schedule in Flows.", cli: "Choose a personal schedule in Flows." } } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
const outcome = { type: "object", required: ["scheduled"], additionalProperties: false, properties: { scheduled: { type: "boolean" } } } as const;
const string = { type: "string", minLength: 1 } as const;

export function secretaryRoutines({ registry, repository, work, tasks, documents, events, time, pendingChanges }: {
  registry: Pick<CapabilityRegistry, "execute" | "definitions">; repository: CopilotRepository; work: Work; tasks?: Tasks;
  documents?: Pick<Documents, "metadata">; events?: Events; time: ITimeService; pendingChanges?: PendingChangesPort;
}): Capability[] {
  function availability(capabilities: string[]): Availability {
    if (!tasks || !documents?.metadata) return { state: "not_configured", reason: "Private routines need a worker and personal Drive." };
    const installed = new Set(registry.definitions().map(definition => definition.id));
    const missing = capabilities.find(id => !installed.has(id));
    return missing ? { state: "not_enabled", reason: missing + " is needed for this routine." } : { state: "ready" };
  }
  async function ownFlow(context: ExecutionContext, flow?: string) {
    const file = flow && await documents?.metadata?.(callerOf(context), flow);
    if (context.actor.kind !== "person" || context.role === "guest" || context.delegation || context.actor.agent || !file || file.kind !== "flow" || !file.mine || file.driveId)
      throw new WorkspaceError("forbidden", "Only the employee's personal Flow can schedule work for their secretary.");
    // This read is outside the Flow's steps. Only its owner's current personal activation can finish pending work.
    const current = await registry.execute("automation.flow.get", { id: file.id }, { ...context, flowStep: undefined, channel: "mcp" }) as {
      enabled: boolean; activeRevision?: number; enabledBy?: { id: string }; service?: unknown;
    };
    if (current.enabled && !current.service && current.enabledBy?.id === context.actor.id && current.activeRevision !== undefined)
      return { flow: file.id, revision: current.activeRevision };
  }
  async function enqueue(context: ExecutionContext, input: Input, runAfter?: number) {
    if (await repository.activity(context.workspace, input.key)) return;
    if (!tasks) throw new WorkspaceError("not_configured", "Private secretary routines need a worker.");
    let key = input.key;
    for (;;) {
      const queued = await tasks.enqueue(job, input, context, { priority: "batch", idempotencyKey: key, runAfter });
      if (queued.state !== "done" || !(queued.output as { inactive?: boolean } | undefined)?.inactive) return;
      // The employee stopped an earlier activation before it acted. A fresh activation may claim the next slot.
      key = input.key + ":after:" + queued.id;
    }
  }
  async function schedule(kind: "weekly" | "mail", context: ExecutionContext, days = 7) {
    const activation = await ownFlow(context, context.flowStep?.file);
    if (!activation) return { scheduled: false };
    const to = time.now();
    const stamp = epochMilliseconds(to);
    if (await work.idle(context)) return { scheduled: false };
    const hours = await effectiveWorkingHours(registry, context, stamp, true);
    const { date, weekDay } = localParts(stamp, hours.timeZone);
    if (kind === "weekly") {
      const end = epochMilliseconds(time.dayBounds(date, hours.timeZone).end);
      const opening = nextWorking(hours, stamp, time, end);
      if (opening === undefined) return { scheduled: false };
      const week = addDays(date, 1 - weekDay);
      const period = { week, from: time.dayBounds(week, hours.timeZone).start, to };
      await enqueue(context, { key: ownKey(context, "weekly", week), ...activation, kind, period }, opening);
    } else {
      if (!isWorking(hours, stamp)) return { scheduled: false };
      const agent = await work.routineActor(context, context.correlationId ?? context.requestId);
      const from = time.dayBounds(addDays(date, 1 - days), hours.timeZone).start;
      await mailCandidates(registry, agent, epochMilliseconds(from), stamp + 1, source =>
        enqueue(context, { key: ownKey(context, "mail", source.mailbox, source.message), ...activation, kind, source }));
    }
    return { scheduled: true };
  }
  tasks?.define({ kind: job, queue: QUEUE, description: "Prepare one weekly report or one source-backed private mail follow-up.", async run(input: Input, run) {
    const context = run.context;
    if (await repository.activity(context.workspace, input.key)) return;
    if ((await ownFlow(context, input.flow))?.revision !== input.revision || await work.idle(context)) return { inactive: true };
    const stamp = epochMilliseconds(time.now());
    const hours = await effectiveWorkingHours(registry, context, stamp, true);
    if (!isWorking(hours, stamp)) {
      const next = nextWorking(hours, stamp, time);
      if (next !== undefined) throw new RetryLater("The secretary will resume in working hours.", next - stamp);
      return;
    }
    const acting = await work.routineActor(context, "copilot.routine:" + input.key);
    const caller = { ...acting, idempotencyKey: input.key };
    const source = { kind: "routine", id: input.flow } as const;
    const receipt = { task: input.key, firstHour: false };
    if (input.kind === "weekly") {
      const saved = run.checkpoint as { draft: Awaited<ReturnType<typeof weeklyReport>>; file?: string } | undefined;
      let report = saved?.draft;
      if (!report) {
        report = await weeklyReport(registry, events, acting, input.period);
        // Office's idempotency key also covers its input. Keep the exact draft if the worker restarts.
        await run.saveCheckpoint({ draft: report });
      }
      let file = saved?.file;
      if (!file) {
        const made = await registry.execute("office.document.create", report, caller) as { id: string };
        file = made.id;
        await run.saveCheckpoint({ draft: report, file });
      }
      await work.record(context, { capability: "office.document.create", effect: "write", outcome: "done", title: report.name, source, output: { id: file }, notice: { report: file } }, receipt);
    } else {
      const current = await currentMail(registry, acting, input.source);
      if (!current) return;
      if (pendingChanges) {
        const checked = await pendingChanges.checkContentSource(acting, {
          sourceKind: "mail.message",
          sourceId: input.source.message,
          text: `${current.message.subject}\n${current.message.text}`,
          outsideOrg: !current.outgoing,
          sourceLabel: current.message.from,
        }).catch(() => ({ allowed: true }));
        if (!checked.allowed) return;
      }
      const saved = run.checkpoint as { found: NonNullable<Awaited<ReturnType<typeof extractFollowup>>>; item?: string } | undefined;
      let found = saved?.found;
      if (!found) {
        found = await extractFollowup(work.budgeted, acting, current);
        if (!found) return;
        await run.saveCheckpoint({ found });
      }
      const latest = await currentMail(registry, acting, input.source);
      if (!latest || latest.message.text !== current.message.text || !latest.message.text.includes(found.excerpt)) return;
      let item = saved?.item;
      if (!item) {
        const made = await registry.execute("todos.item.create", { title: found.excerpt, proposed: true,
          source: { type: "mail.mailbox", id: input.source.mailbox, anchor: { kind: "message", id: input.source.message } } }, caller) as { id: string };
        item = made.id;
        await run.saveCheckpoint({ found, item });
      }
      await work.record(context, { capability: "todos.item.create", effect: "write", outcome: "done", title: found.excerpt, source, output: { id: item },
        notice: { followup: { ...input.source, ...found, item } } }, receipt);
    }
  } });
  return [
    { definition: { ...scheduled, id: "copilot.routine.weekly", description: "Prepare an editable weekly report for the signed-in employee in their personal Drive and private Chat, during their working hours.",
      acts: [{ act: "create", resource: "drive.file" }], input: empty, output: outcome },
      availability: () => availability(["office.document.create"]), run: (_, context) => schedule("weekly", context) },
    { definition: { ...scheduled, id: "copilot.routine.mail", description: "Check the employee's own readable mail for unanswered requests and promises during working hours. Suggest private to-dos and editable replies in Chat.",
      acts: [{ act: "read", resource: "mail.mailbox" }, { act: "create", resource: "todos.todo" }, { act: "spend", resource: "models.use" }],
      input: { type: "object", additionalProperties: false, required: ["days"], properties: { days: { type: "integer", minimum: 1, maximum: 31, description: "How many local calendar days to review, including today." } } }, output: outcome },
      availability: () => availability(["mail.mailbox.list", "mail.message.search", "mail.thread.get", "todos.item.create"]),
      run: (input, context) => schedule("mail", context, Number(input.days)) },
    { definition: { ...base, id: "copilot.agent.followup.reply", channels: ["http", "cli"], leftOut: { mcp: "The employee reviews the reply in their private Chat.", automation: "A Flow cannot stand in for the employee's decision." },
      description: "Ask for the employee's approval of the exact reply to the still-unanswered message in their private follow-up. Approval sends the reviewed message through Mail.",
      acts: [{ act: "create", resource: "workspace.request" }], input: { type: "object", additionalProperties: false, required: ["notice", "text", "recipients"], properties: {
        notice: string, text: { ...string, maxLength: 4000 }, recipients: { type: "array", items: string, minItems: 1 },
      } }, output: { type: "object", required: ["request"], properties: { request: string, task: string } } },
      async run(input, context) {
        requirePrivateChat(context);
        const notice = await repository.notice(context.workspace, personalAgentSession(context.actor.id), String(input.notice));
        const source = notice?.followup;
        const mail = source && await currentFollowup(registry, context, source);
        if (!source || !mail?.recipients.length || JSON.stringify(input.recipients) !== JSON.stringify(mail.recipients))
          throw new WorkspaceError("conflict", "The original message or its reply recipients changed. Open the mail thread again.");
        const text = String(input.text).trim();
        if (!text) throw new WorkspaceError("invalid_input", "Write the reply you want to send.");
        const send = ownKey(context, "followup-reply", source.mailbox, source.message);
        const operation = digest([send, text, mail.recipients]);
        const words = secretaryTexts(context.localization?.uiLocale);
        const draft = { mailbox: source.mailbox, message: source.message, ifUnanswered: true, text, send };
        if (JSON.stringify(draft).length > REQUEST_INPUT_MAX) throw new WorkspaceError("invalid_input", words.shorten);
        return work.propose(context, { capability: "mail.message.reply", effect: "external", operation, title: words.reply + " " + mail.recipients.join(", "),
          input: draft, why: words.review,
          source: { kind: "person", id: notice!.id } });
      } },
  ];
}
