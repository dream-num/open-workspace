import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { PlatformAnswer } from "@open-workspace/core/chat-platform";
import { platformScheduleCapabilities as ops, platformScheduleEvents, platformScheduleRunTask, type PlatformSchedule, type PlatformScheduleRunTask } from "@open-workspace/core/chat-platform-schedules";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import { fileRef } from "@open-workspace/core/files";
import { automationDstPolicy, type Instant } from "@open-workspace/core/localization";
import { administers } from "@open-workspace/core/organization";
import { addDays, atTime, createTimeService, dateOf, daysBetween, epochMilliseconds, timeOf, type ITimeService } from "@open-workspace/intl/time";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CAPABILITIES, contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import { callerOf, DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { LOCALIZATION, productLocalization } from "@open-workspace/server-core/localization";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { RetryLater, TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { APPS_REPOSITORY } from "./apps-repository.ts";
import { CHAT_PLATFORM_REPOSITORY } from "./chat-platform-repository.ts";
import { PLATFORM_SCHEDULE_REPOSITORY } from "./chat-platform-schedules-repository.ts";
import { platformAnswerRequest, queuePlatformRequest } from "./chat-platform-sender.ts";
import { reportFiles, reportWeek, weeklyReport, type ListedFile } from "./chat-platform-weekly-report.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export const platformScheduleServices = [SERVICE_ACCOUNTS, PLATFORM_SCHEDULE_REPOSITORY, APPS_REPOSITORY, LOCALIZATION, DOCUMENTS, AUDIT_LOG];
export const registeredPlatformScheduleEvents = Object.values(platformScheduleEvents);
const due = "identity.platform.schedule.due";
type Weekly = PlatformSchedule["schedule"];
type Add = Omit<PlatformSchedule, "id" | "schedule"> & { schedule: Pick<Weekly, "start" | "recurrence"> & Partial<Pick<Weekly, "timeZone" | "dst">> };

// The checkpoint and the sender task commit together, including the outcome of a refused read.
function alreadyPosted(checkpoint: unknown) {
  if (!checkpoint || checkpoint === true) return checkpoint === true;
  const refusal = checkpoint as ErrorBody;
  throw new WorkspaceError(refusal.code, refusal.message, refusal);
}

// Start at the matching weekday in the current week even if the local series began years ago.
function nextWeekly(time: ITimeService, schedule: Weekly, from: Instant, includeStart: boolean) {
  time.assertAuthoritative();
  const { start, timeZone, dst } = schedule;
  const first = dateOf(start), hour = timeOf(start);
  const weeks = Math.max(0, Math.floor(daysBetween(first, dateOf(time.toLocal(from, timeZone))) / 7));
  const threshold = epochMilliseconds(from) + (includeStart ? 0 : 1);
  for (let date = addDays(first, weeks * 7); ; date = addDays(date, 7)) {
    const local = atTime(date, hour);
    // An ambiguous start can be corrected at setup. Rejecting a later occurrence leaves the other weeks armed.
    if (date !== first && (dst.skipped === "reject" || dst.repeated === "reject")) {
      const { kind } = time.resolve(local, timeZone);
      if ((kind === "skipped" && dst.skipped === "reject") || (kind === "repeated" && dst.repeated === "reject")) continue;
    }
    const at = time.toInstant(local, timeZone, dst).instant;
    if (at && epochMilliseconds(at) >= threshold) return at;
  }
}

export function registerPlatformSchedules(server: ServerContext, services: Services, running: RunningModule) {
  const repository = services.find(PLATFORM_SCHEDULE_REPOSITORY), installations = services.find(CHAT_PLATFORM_REPOSITORY);
  const accounts = services.find(SERVICE_ACCOUNTS), apps = services.find(APPS_REPOSITORY), resolve = services.get(IDENTITY).delegation;
  const platforms = services.find(CHAT_PLATFORMS), registry = services.find(CAPABILITIES), tasks = services.find(TASKS), events = services.find(EVENTS);
  if (!repository || !installations || !accounts || !apps || !resolve || !platforms || !registry || !tasks || !events) return;
  const documents = services.find(DOCUMENTS), audit = services.find(AUDIT_LOG);
  const time = services.find(TIME) ?? createTimeService();
  const localization = services.find(LOCALIZATION);
  const organizationLocale = async (workspace: string) => await localization?.resolve({ workspace }) ?? productLocalization;

  const standing = async (workspace: string, id: string) => {
    const account = await accounts.of(id);
    if (!account?.active || account.workspace !== workspace) return;
    const grant = await apps.grantOf(workspace, id, id);
    const principal = grant && await resolve(grant.id, { id, name: account.name });
    if (principal?.kind === "service" && principal.user.id === id && principal.workspace?.id === workspace && principal.via?.client === id) {
      return contextFor(principal, "automation");
    }
  };

  const wait = (row: PlatformSchedule, occurrence: Instant, context: ExecutionContext) => {
    const input: PlatformScheduleRunTask = { id: row.id, installationId: row.installationId, occurrence };
    return tasks.enqueue(due, input, { workspace: context.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [],
      requestId: context.requestId, localization: context.localization }, { runAfter: epochMilliseconds(occurrence), idempotencyKey: row.id + "/" + occurrence });
  };

  // The timer keeps the weekly series alive even when its service account cannot run this occurrence.
  tasks.define({ kind: due, queue: OUTSIDE_QUEUE, description: "Queue the installation's weekly report and arm its next local occurrence.",
    async run(input: PlatformScheduleRunTask, { context }) {
      const { id, installationId, occurrence } = input;
      const row = await repository.get(context.workspace, installationId, id);
      if (!row) return;
      const now = time.now();
      const remaining = epochMilliseconds(occurrence) - epochMilliseconds(now);
      if (remaining > 0) throw new RetryLater("The weekly report is not due yet.", remaining);
      const next = nextWeekly(time, row.schedule, now, false);
      const installation = await installations.installation(context.workspace, installationId);
      const as = installation?.state === "active" && await standing(context.workspace, row.serviceAccount);
      const locale = await organizationLocale(context.workspace);
      await repository.atomically(async store => {
        if (!await store.advance(context.workspace, installationId, id, occurrence, next)) return;
        await wait(row, next, { ...context, localization: locale });
        if (as) await tasks.enqueue(platformScheduleRunTask, input, { ...as, localization: locale }, { idempotencyKey: id + "/" + occurrence });
      });
    },
  });

  tasks.define({ kind: platformScheduleRunTask, queue: OUTSIDE_QUEUE, description: "Read a weekly report under the service account's own grants and queue the bot's post.",
    async run({ installationId, id, occurrence }: PlatformScheduleRunTask, run) {
      const { context } = run;
      const row = await repository.get(context.workspace, installationId, id);
      if (!row) return;
      if (context.actor.kind !== "service" || context.actor.id !== row.serviceAccount) {
        throw new WorkspaceError("forbidden", "Only the schedule's service account can run its report.");
      }
      if (alreadyPosted(run.checkpoint)) return;
      const installation = await installations.installation(context.workspace, installationId);
      if (installation?.state !== "active") return;
      const current = await standing(context.workspace, row.serviceAccount);
      if (!current || current.delegation?.grant !== context.delegation?.grant) return;
      const connector = platforms.get(installation.platform)?.connect(installation.botUserId);
      if (!connector) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
      const locale = await organizationLocale(context.workspace);
      const as = { ...context, role: current.role, scopes: context.scopes.filter(scope => current.scopes.includes(scope)), localization: locale };
      const catalog = locale.uiLocale === "zh-CN" ? chinese : english;
      if (!documents || !audit) throw new WorkspaceError("not_configured", "The weekly report requires Drive and the audit log.");
      let answer: Pick<PlatformAnswer, "text" | "links">;
      let refusal: WorkspaceError | undefined;
      let sourceRefused = false;
      try {
        const caller = callerOf(as);
        const week = reportWeek(time, occurrence, locale);
        // Drive records a missing read scope itself. With that scope, check the scheduled source before listing.
        const sourceDenied = as.scopes.includes("read") && !await documents.allowed(caller, row.sourceId, "read");
        const files = sourceDenied ? undefined : await reportFiles(await registry.execute("drive.file.list", {}, as, run.signal) as ListedFile[],
          row.sourceId, week.start, documents, caller);
        if (!files) {
          sourceRefused = true;
          throw new WorkspaceError("forbidden", "The reporting account cannot read the scheduled folder or shared drive.");
        }
        answer = await weeklyReport(files, week, locale, connector.supports.links, server.config.url);
      } catch (error) {
        if (!isWorkspaceError(error) || error.code !== "forbidden") throw error;
        refusal = error;
        answer = { text: catalog["identity.platformSchedule.refused"] };
      }
      const request = platformAnswerRequest(connector, { conversation: row.conversation, ...answer }, server.config.url);
      if (request.kind === "unsupported") throw new WorkspaceError("unsupported", "The chat platform cannot post a report to this conversation.");
      await repository.atomically(async store => {
        if (alreadyPosted(await run.readCheckpoint()) || !await store.get(context.workspace, installationId, id)) return;
        if (sourceRefused) await audit.add({
          id: randomUUID(), at: epochMilliseconds(time.now()), workspace: as.workspace, actor: as.actor, channel: as.channel,
          capability: platformScheduleRunTask, requestId: as.requestId, taskId: as.taskId, correlationId: as.correlationId,
          delegation: as.delegation, outcome: "forbidden", operation: { resource: fileRef(as.workspace, row.sourceId) },
        });
        await queuePlatformRequest(tasks, as, installationId, request);
        await run.saveCheckpoint(refusal?.toBody() ?? true);
      });
      if (refusal) throw refusal;
    },
  });

  const admin = <Input extends { installationId: string }>(definition: CapabilityDefinition, action: (input: Input, as: ExecutionContext) => unknown): Capability => {
    return { definition, async run(given, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only an organization administrator can manage chat schedules.");
      const input = given as Input;
      if (!await installations.installation(as.workspace, input.installationId)) throw new WorkspaceError("not_found", "There is no such chat installation in this organization.");
      return action(input, as);
    } };
  };
  (running.capabilities ??= []).push(
    admin<Add>(ops.add, async (input, as) => {
      if (!await standing(as.workspace, input.serviceAccount)) throw new WorkspaceError("not_found", "There is no such active service account in this organization.");
      const locale = await organizationLocale(as.workspace);
      const schedule: Weekly = { ...input.schedule, timeZone: input.schedule.timeZone ?? locale.timeZone, dst: input.schedule.dst ?? automationDstPolicy };
      if (!time.isZone(schedule.timeZone)) throw new WorkspaceError("invalid_input", "The schedule needs an IANA time zone.");
      const row: PlatformSchedule = { ...input, id: randomUUID(), schedule };
      const next = nextWeekly(time, schedule, time.now(), true);
      return repository.atomically(async store => {
        if (!await store.add(as.workspace, row, next)) throw new WorkspaceError("not_found", "The installation or active service account no longer exists.");
        await wait(row, next, { ...as, localization: locale });
        await events.publish(as, platformScheduleEvents.added.type, { installationId: row.installationId, id: row.id }, { subject: row.id });
        return row;
      });
    }),
    admin(ops.list, (input, as) => repository.list(as.workspace, input.installationId)),
    admin<{ installationId: string; id: string }>(ops.remove, (input, as) => repository.atomically(async store => {
      const removed = await store.remove(as.workspace, input.installationId, input.id);
      if (removed) await events.publish(as, platformScheduleEvents.removed.type, input, { subject: input.id });
      return { removed };
    })),
  );
}
