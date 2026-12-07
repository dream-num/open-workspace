import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { PROACTIVE_RULE } from "@open-workspace/copilot-contracts";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { EmergencyStopPort } from "@open-workspace/server-core/aiops";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { CallMeetingInfo } from "@open-workspace/server-core/call-agents";
import type { MeetingMinutesSource } from "@open-workspace/server-core/call-permissions";
import type { Calls } from "@open-workspace/server-core/calls";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { personalAgentSession } from "./conversation.ts";
import type { CopilotRepository } from "./repository.ts";
import { QUEUE, type Work } from "./work.ts";

/*
 * Private recaps for absent meeting invitees (MA9; AGH-181, HAT-62).
 *
 * Each invited active member of the organization who did not attend receives a private recap from their own
 * Workspace Agent, derived solely from the ONE set of meeting minutes (WSA-056) and never from another person's
 * private call answers (AGH-154). Delivery happens ONLY when that member can actually read the minutes (either
 * via minutes.summary read permission or read permission on the filed minutes document). A member without read
 * access receives nothing. A member whose own agent does no work on its own receives a native notification with
 * the link (still only when they have read access).
 */

export const MEETING_RECAPS_SETTING = "copilot.meetingRecaps";
export const ABSENT_RECAP_JOB = "copilot.meeting.absentRecap";

export const meetingRecapSettings: ServerConfigDefinition[] = [
  {
    key: MEETING_RECAPS_SETTING,
    version: 1,
    type: "boolean",
    default: true,
    scopes: ["organization", "user"],
    effect: "live",
    label: "Absent meeting recaps",
    description: "Send a private recap from your Workspace Agent when minutes are ready for a meeting you were invited to and missed, when you have access to read them.",
  },
];

interface AbsentRecapJobInput {
  person: string;
  summary: string;
  file?: string;
}

export function absentMeetingRecaps(options: {
  work: Work;
  repository: CopilotRepository;
  configuration: ConfigurationService;
  agents: { pausedAt(workspace: string, person: string): Promise<number | undefined> };
  time: ITimeService;
  events?: Events;
  tasks?: Tasks;
  notifications?: Notifications;
  memberships?: Memberships;
  calls?: Calls;
  documents?: Pick<Documents, "allowed">;
  emergencyStop?: EmergencyStopPort;
  minutes(): MeetingMinutesSource | undefined;
  meetingInfo(): CallMeetingInfo | undefined;
  aiFeedback?: Pick<AiFeedbackPort, "registerOutput">;
}) {
  const { work, repository, configuration, agents, time, events, tasks, notifications, memberships, calls, documents, aiFeedback } = options;

  async function attendedSet(workspace: string, call: string): Promise<Set<string>> {
    const attended = new Set<string>();
    if (!calls?.participants) return attended;
    const rows = await calls.participants(workspace, call).catch(() => []);
    for (const row of rows) {
      if (row.kind === "agent") continue;
      if (row.admission === "admitted" || row.admission === "left" || row.joinedAt !== undefined) {
        attended.add(row.user.id);
      }
    }
    return attended;
  }

  async function canReadMinutes(context: ExecutionContext, summary: string, file?: string): Promise<boolean> {
    const source = options.minutes();
    if (source?.checkRead) {
      try {
        await source.checkRead(context, summary);
        return true;
      } catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled", "not_configured", "conflict"].includes(error.code)) {
          throw error;
        }
      }
    }
    if (file && documents?.allowed) {
      return documents.allowed(callerOf(context), file, "read");
    }
    return false;
  }

  async function deliverOne(workspace: string, person: string, summary: string, fileOverride?: string) {
    // Guests and removed/suspended accounts never receive an internal absent-invitee recap.
    let role: ExecutionContext["role"] | undefined;
    if (memberships?.roles) {
      const roles = await memberships.roles(workspace, [person]);
      role = roles.get(person);
      if (!role || role === "guest") return;
    }

    const enabled = await configuration.value<boolean>(MEETING_RECAPS_SETTING, placesOf(workspace, person));
    if (enabled === false) return;

    const source = options.minutes();
    const described = await source?.describe?.(workspace, summary);
    if (!described) return;

    const info = await options.meetingInfo()?.forCall(workspace, described.call);
    if (!info || info.host === person || !info.invitees.includes(person)) return;

    const attended = await attendedSet(workspace, described.call);
    if (attended.has(person)) return;

    const file = fileOverride ?? described.document ?? info.minutesFile;
    const personCtx: ExecutionContext = {
      workspace,
      ...(role ? { role } : {}),
      actor: { kind: "person", id: person, name: person },
      channel: "automation",
      requestId: randomUUID(),
      scopes: ["read", "write"],
    };

    // Strict access check: an absent invitee who cannot read the minutes receives nothing (AGH-181, HAT-62).
    if (!await canReadMinutes(personCtx, summary, file)) return;

    const noticeId = "absent-recap-" + createHash("sha256").update(`${summary}:${person}`).digest("hex");
    const session = personalAgentSession(person);
    if (await repository.notice(workspace, session, noticeId)) return;

    // Organization-wide Emergency Stop halts all proactive absent-meeting recaps (BP63 O.7).
    if (await options.emergencyStop?.isActive(workspace)) return;

    const at = epochMilliseconds(time.now());
    const agent = await repository.agent(workspace, person);
    const proactiveOn = (await configuration.value<boolean>(PROACTIVE_RULE, placesOf(workspace, person))) !== false;
    const paused = (await agents.pausedAt(workspace, person)) !== undefined;
    const currentWork = await repository.work(workspace, person);
    const agentWorksOnOwn = Boolean(agent && proactiveOn && !paused && currentWork?.stoppedAt === undefined);

    if (agentWorksOnOwn && agent) {
      await repository.atomically(async (store) => {
        const latestAgent = await store.agent(workspace, person);
        const latestWork = await store.work(workspace, person);
        if (!latestAgent || latestWork?.stoppedAt !== undefined || await options.emergencyStop?.isActive(workspace)) return;
        await work.conversation.deliver(store, personCtx, latestAgent, {
          id: noticeId,
          at,
          kind: "work",
          meetingRecap: {
            summary,
            call: described.call,
            meeting: info.meeting,
            ...(info.title ? { title: info.title } : {}),
            ...(file ? { file } : {}),
          },
        }, "work");
      });
      await aiFeedback?.registerOutput({
        workspace,
        outputId: `recap:${summary}:${person}`,
        outputKind: "proactive_message",
        app: "copilot",
        useId: "minutes.summary",
        knowledgeSources: [`minutes.summary:${summary}`],
        recipientUserId: person,
        ...(info.title ? { outputText: info.title } : {}),
      }).catch(() => undefined);
      return;
    }

    // Member whose agent does no work on its own receives a native notification with the link (AGH-181).
    const link = file ? `/#/file/${file}` : `/#/meet/minutes/${summary}/0`;
    await notifications?.notify(personCtx, {
      app: "copilot",
      category: "message",
      recipients: [person],
      includeActor: true,
      key: `copilot.absentRecap:${summary}:${person}`,
      title: { id: "copilot.notify.meetingRecapLink" },
      link,
    });
  }

  async function scheduleAbsent(workspace: string, summary: string, trigger: string, file?: string, onlyPerson?: string) {
    const described = await options.minutes()?.describe?.(workspace, summary);
    if (!described) return;
    const info = await options.meetingInfo()?.forCall(workspace, described.call);
    if (!info || !info.invitees.length) return;
    const attended = await attendedSet(workspace, described.call);
    const candidates = (onlyPerson ? [onlyPerson] : info.invitees).filter(
      (person) => person !== info.host && info.invitees.includes(person) && !attended.has(person),
    );
    if (!candidates.length) return;

    const roles = memberships?.roles ? await memberships.roles(workspace, candidates) : undefined;
    for (const person of new Set(candidates)) {
      if (roles) {
        const role = roles.get(person);
        if (!role || role === "guest") continue;
      }
      const context: ExecutionContext = {
        workspace,
        actor: { kind: "person", id: person, name: person },
        channel: "automation",
        requestId: randomUUID(),
        scopes: ["read", "write"],
      };
      if (tasks) {
        await tasks.enqueue(
          ABSENT_RECAP_JOB,
          { person, summary, ...(file ? { file } : {}) } satisfies AbsentRecapJobInput,
          context,
          { priority: "batch", idempotencyKey: `absent-recap:${trigger}:${workspace}:${summary}:${person}` },
        );
      } else {
        await deliverOne(workspace, person, summary, file);
      }
    }
  }

  tasks?.define({
    kind: ABSENT_RECAP_JOB,
    queue: QUEUE,
    maxAttempts: 6,
    description: "Deliver a private meeting recap from the one set of minutes to an absent invitee who has read access.",
    async run(input: AbsentRecapJobInput, run) {
      if (input.person !== run.context.actor.id) return;
      await deliverOne(run.context.workspace, input.person, input.summary, input.file);
    },
  });

  events?.subscribe({
    name: "copilot.meeting-absent-recaps",
    types: ["minutes.summary.ready", "meet.minutes.posted"],
    wants: (event) =>
      (event.module === "minutes" && event.type === "minutes.summary.ready") ||
      (event.module === "meet" && event.type === "meet.minutes.posted"),
    async handle(event) {
      const data = event.data as { summary?: string; file?: string };
      if (!data.summary) return;
      const trigger = event.type === "meet.minutes.posted" ? "posted" : "ready";
      await scheduleAbsent(event.workspace, data.summary, trigger, data.file);
    },
  });

  events?.subscribe({
    name: "copilot.meeting-absent-recap-grant",
    types: ["authorization.access.changed"],
    wants: (event) => {
      if (event.module !== "authorization") return false;
      const grant = event.data as { type?: string; removed?: boolean; subject?: { kind?: string } };
      return grant.type === "minutes.summary" && !grant.removed && grant.subject?.kind === "user";
    },
    async handle(event) {
      const grant = event.data as { resource?: string; subject?: { id?: string } };
      if (!grant.resource || !grant.subject?.id) return;
      await scheduleAbsent(event.workspace, grant.resource, `grant:${event.id}`, undefined, grant.subject.id);
    },
  });
}
