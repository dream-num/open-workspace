import { createHash, randomUUID } from "node:crypto";
import { namesAgent, personInPerson } from "@open-workspace/core/agent-delegation";
import {
  AFTER_MEETING_DEFAULTS, callAfterMeetingCapabilities,
  type ActionFollowupView, type MeetingMinutesPostPreview, type MeetingMinutesPostView, type MinutesShareRole,
} from "@open-workspace/core/call-after-meeting";
import { minutesDocumentCommand } from "@open-workspace/core/call-artifacts";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { createTimeService, epochMilliseconds, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { CallMeetingInfo } from "@open-workspace/server-core/call-agents";
import type { MeetingMinutesSource, MeetingTodos } from "@open-workspace/server-core/call-permissions";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { MeetingConversationPosts } from "@open-workspace/server-core/chat-posts";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { ActionFollowupRecord, MeetingRecord, MeetRepository, MinutesPostRecord } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * After the meeting (MA9; requirements-agent-host, AGH-180 to AGH-183, section 8, section 10 items 9 & 10;
 * HAT-61 to HAT-64):
 *
 * - Minutes posted back to the meeting's linked Chat conversation once (idempotent), as a standard Drive file card
 *   granting conversation members viewer (default), commenter or editor access following membership (AGH-180, CHAT-040,
 *   CHAT-041), directly by default or held for host review when "show me first" (`reviewBeforePost`) is set.
 * - Uses the ONE set of minutes from `modules/minutes` (WSA-056) and never includes private MA6 answers (AGH-154).
 * - Proposes action items with a clear owner as pending to-dos via `MEETING_TODOS`, preserving `acceptedInMeeting`
 *   while still requiring the owner's confirmation (AGH-182, Owner Decision #9, CAL-010).
 * - Follows tracked action items until done, dismissed, muted by the owner (WSA-031), or past the follow-up window
 *   (default 30 days after due, section 8), using the workspace's injectable clock: private pre-due reminder to the
 *   owner, live status at the next occurrence's opening, and overdue notice to the host (AGH-183, HAT-63, HAT-64).
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const FOLLOWUP_CHECK_TASK = "meet.followup.check";

const orgScope = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
export const meetAfterMeetingSettings: ServerConfigDefinition[] = [
  {
    ...orgScope,
    key: "meet.actionFollowUpDays",
    type: "integer",
    default: AFTER_MEETING_DEFAULTS.followUpDays,
    minimum: 1,
    maximum: 365,
    label: "Follow up meeting action items (days after due)",
    description: "How many days after an action item's due date the hosting agent keeps following it before stopping (default 30 days).",
  },
  {
    ...orgScope,
    key: "meet.actionReminderLeadHours",
    type: "integer",
    default: AFTER_MEETING_DEFAULTS.reminderLeadHours,
    minimum: 1,
    maximum: 168,
    label: "Pre-due action reminder lead (hours)",
    description: "How many hours before a tracked meeting action item is due the hosting agent sends its owner a private reminder (default 24 hours).",
  },
];

export const meetAfterMeetingNotificationTexts = {
  "en-US": {
    "meet.notify.minutesReview": "Meeting minutes for {title} are ready to review before posting",
    "meet.notify.followupDue": "{agent}: reminder — \"{title}\" is due on {due}",
    "meet.notify.followupOverdue": "{agent}: \"{title}\" ({owner}) is overdue (due {due})",
    "meet.notify.followupMuted": "{owner} asked {agent} to stop sending reminders for \"{title}\"",
  },
  "zh-CN": {
    "meet.notify.minutesReview": "「{title}」的会议纪要已准备好，发布前请审核",
    "meet.notify.followupDue": "{agent}提醒：「{title}」将于 {due} 到期",
    "meet.notify.followupOverdue": "{agent}提醒：{owner} 负责的「{title}」已逾期（截止 {due}）",
    "meet.notify.followupMuted": "{owner} 已请{agent}停止发送关于「{title}」的提醒",
  },
} as const;

export interface MeetAfterMeetingOptions {
  repository: MeetRepository;
  calls: Calls;
  events?: Events;
  memberships?: Pick<Memberships, "people" | "roles">;
  notifications?: Notifications;
  tasks?: Tasks;
  time?: ITimeService;
  accounts(): AgentAccounts | undefined;
  feed?(): InsideAgentFeed | undefined;
  minutesSource(): MeetingMinutesSource | undefined;
  meetingTodos(): MeetingTodos | undefined;
  conversationPosts(): MeetingConversationPosts | undefined;
  documents?(): Pick<Documents, "allowed"> | undefined;
  delegations?(): AgentDelegations | undefined;
  capabilities(): Pick<CapabilityRegistry, "execute" | "definitions"> | undefined;
  settings(workspace: string): Promise<{ followUpDays: number; reminderLeadHours: number }>;
  isOn(workspace: string): Promise<boolean>;
  log(error: unknown, message: string): void;
}

const postViewOf = (row: MinutesPostRecord): MeetingMinutesPostView => ({
  summary: row.summary,
  meeting: row.meeting,
  call: row.call,
  conversation: row.conversation,
  ...(row.thread ? { thread: row.thread } : {}),
  host: row.host,
  state: row.state,
  share: row.share,
  reviewBeforePost: row.reviewBeforePost,
  ...(row.file ? { file: row.file } : {}),
  ...(row.message ? { message: row.message } : {}),
  summaryRevision: row.summaryRevision,
  ...(row.preview ? { preview: row.preview } : {}),
  ...(row.error ? { error: row.error } : {}),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  ...(row.postedAt !== undefined ? { postedAt: row.postedAt } : {}),
});

const followupViewOf = (
  row: ActionFollowupRecord,
  extra?: { ownerName?: string; todoState?: "pending" | "open" | "done" | "dismissed"; overdue?: boolean },
): ActionFollowupView => ({
  id: row.id,
  meeting: row.meeting,
  call: row.call,
  summary: row.summary,
  todoId: row.todoId,
  host: row.host,
  owner: row.owner,
  ...(extra?.ownerName ? { ownerName: extra.ownerName } : {}),
  title: row.title,
  ...(row.dueDate ? { dueDate: row.dueDate } : {}),
  state: row.state,
  ...(extra?.todoState ? { todoState: extra.todoState } : {}),
  ...(extra?.overdue !== undefined ? { overdue: extra.overdue } : {}),
  ...(row.remindedBeforeAt !== undefined ? { remindedBeforeAt: row.remindedBeforeAt } : {}),
  ...(row.overdueNotifiedAt !== undefined ? { overdueNotifiedAt: row.overdueNotifiedAt } : {}),
  ...(row.followUntil !== undefined ? { followUntil: row.followUntil } : {}),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

function formatMinutesPostText(preview: MeetingMinutesPostPreview): string {
  const lines: string[] = [`Meeting minutes for "${preview.title}"`];
  if (preview.decisions.length) {
    lines.push("", "Decisions:", ...preview.decisions.map((decision) => `• ${decision}`));
  }
  if (preview.actionItems.length) {
    lines.push("", "Action items:", ...preview.actionItems.map((item) => {
      const meta = [item.ownerName ?? item.owner, item.dueDate, item.acceptedInMeeting ? "accepted in the meeting" : undefined].filter(Boolean).join(", ");
      return `• ${item.text}${meta ? ` (${meta})` : ""}`;
    }));
  }
  if (preview.parkedItems?.length) {
    lines.push("", "Parked items:", ...preview.parkedItems.map((item) => `• ${item.text}${item.raisedByName ? ` (${item.raisedByName})` : ""}`));
  }
  if (preview.openQuestions?.length) {
    lines.push("", "Open questions:", ...preview.openQuestions.map((q) => `• ${q.question}${q.askedByName ? ` (${q.askedByName})` : ""}`));
  }
  if (lines.length === 1) lines.push("", "The meeting minutes are ready below.");
  return lines.join("\n");
}

export function createMeetAfterMeeting(options: MeetAfterMeetingOptions) {
  const { repository, calls, events, memberships, notifications, tasks, log } = options;
  const time = options.time ?? createTimeService();
  const now = () => epochMilliseconds(time.now());

  const REVOKED_PREFIX = "revoked:";
  const revokedKey = (call: string) => `${REVOKED_PREFIX}${call}`;
  const isRevokedSentinel = (summary: string) => summary.startsWith(REVOKED_PREFIX);
  const REVOKED_REASONS = new Set(["stopped", "removed", "agent_paused", "appointer_left"]);
  // In-flight deduplication per (workspace, summary) to prevent duplicate posts under concurrent event delivery.
  const inFlight = new Map<string, Promise<unknown>>();

  // Durable revocation record (AGH-004): persisted in meet_minutes_posts so split API/Worker processes and restarts
  // honor revocation before both follow-up registration and automatic minutes posting.
  async function markRevoked(workspace: string, meeting: string, call: string, host: string, reason = "stopped") {
    const at = now();
    const key = revokedKey(call);
    const existing = await repository.minutesPost(workspace, key).catch(() => undefined);
    await repository.putMinutesPost({
      workspace,
      summary: key,
      meeting,
      call,
      conversation: "",
      host,
      state: "skipped",
      share: "viewer",
      reviewBeforePost: false,
      summaryRevision: 0,
      error: `Hosting appointment was revoked (${reason}).`,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    });
  }

  async function clearRevoked(workspace: string, call: string) {
    const key = revokedKey(call);
    const existing = await repository.minutesPost(workspace, key).catch(() => undefined);
    if (!existing || existing.summaryRevision !== 0) return;
    await repository.putMinutesPost({
      ...existing,
      summaryRevision: 1,
      error: undefined,
      updatedAt: now(),
    });
  }

  async function isRevoked(workspace: string, call: string): Promise<boolean> {
    const sentinel = await repository.minutesPost(workspace, revokedKey(call)).catch(() => undefined);
    if (sentinel?.summaryRevision === 0) return true;
    const appointment = await repository.agentAppointmentOfCall(workspace, call).catch(() => undefined);
    if (appointment?.delegation) {
      const del = await options.delegations?.()?.get(workspace, appointment.delegation).catch(() => undefined);
      if (del?.ended && REVOKED_REASONS.has(del.ended)) return true;
    }
    return false;
  }

  async function canReadMinutesPost(context: ExecutionContext, row: MinutesPostRecord): Promise<boolean> {
    const source = options.minutesSource();
    if (source?.checkRead) {
      try {
        await source.checkRead(context, row.summary);
        return true;
      } catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden", "not_enabled", "not_configured", "conflict"].includes(error.code)) {
          throw error;
        }
      }
    }
    if (row.file) {
      const docs = options.documents?.();
      if (docs?.allowed) return docs.allowed(callerOf(context), row.file, "read");
    }
    return false;
  }

  async function projectPostForCaller(
    context: ExecutionContext,
    row: MinutesPostRecord,
    meeting: MeetingRecord,
    isAdmin: boolean,
  ): Promise<MeetingMinutesPostView | undefined> {
    if (isRevokedSentinel(row.summary)) return undefined;
    const isHostOrAdmin = isAdmin || meeting.host === context.actor.id;
    // Never expose unapproved ("show me first") previews or non-posted drafts to non-host callers.
    if (row.state !== "posted") {
      return isHostOrAdmin ? postViewOf(row) : undefined;
    }
    if (isHostOrAdmin) return postViewOf(row);
    const readable = await canReadMinutesPost(context, row);
    if (context.role === "guest" && !readable) return undefined;
    if (!readable) {
      const { preview: _dropPreview, file: _dropFile, ...redacted } = postViewOf(row);
      return redacted;
    }
    return postViewOf(row);
  }

  async function resolveNames(workspace: string, ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length || !memberships) return new Map();
    const people = await memberships.people(workspace, unique).catch(() => []);
    return new Map(people.map((person) => [person.id, person.name]));
  }

  async function hostContextFor(workspace: string, host: string): Promise<ExecutionContext | undefined> {
    const roles = await memberships?.roles?.(workspace, [host]).catch(() => undefined);
    const role = roles?.get(host);
    if (memberships && (!role || role === "guest")) return undefined;
    const people = await memberships?.people(workspace, [host]).catch(() => []);
    const name = people?.[0]?.name ?? host;
    return {
      workspace,
      ...(role ? { role } : {}),
      actor: { id: host, name, kind: "person" },
      scopes: ["read", "write"],
      channel: "automation",
      requestId: randomUUID(),
    };
  }

  function dueEndMs(dueDate: string | undefined, timeZone: string): number | undefined {
    if (!dueDate || !isPlainDate(dueDate)) return undefined;
    const zone = time.isZone(timeZone) ? timeZone : "UTC";
    return epochMilliseconds(time.dayBounds(dueDate, zone).end);
  }

  async function scheduleFollowupCheck(workspace: string, followup: ActionFollowupRecord, runAfter: number, tag: string) {
    if (!tasks) return;
    const ctx = await hostContextFor(workspace, followup.host);
    if (!ctx) return;
    await tasks.enqueue(
      FOLLOWUP_CHECK_TASK,
      { workspace, meeting: followup.meeting, followupId: followup.id },
      ctx,
      {
        runAfter: Math.max(now(), runAfter),
        priority: "batch",
        idempotencyKey: `meet-followup:${workspace}:${followup.id}:${tag}:${runAfter}`,
      },
    ).catch((error) => log(error, "Scheduling action-item follow-up check failed"));
  }

  /** Ensures the ONE Drive Smart Doc exists for this summary revision (`WSA-056`: never creates a second set of minutes). */
  async function ensureMinutesDocument(
    hostContext: ExecutionContext,
    summaryId: string,
    revision: number,
    existingDoc?: string,
  ): Promise<string | undefined> {
    if (existingDoc) return existingDoc;
    const registry = options.capabilities();
    if (!registry || !registry.definitions().some((def) => def.id === minutesDocumentCommand.id)) return undefined;
    const created = await registry.execute(minutesDocumentCommand.id, { summary: summaryId, expectedRevision: revision }, hostContext) as { file: string };
    return created.file;
  }

  /** Builds the public preview from the ONE set of minutes (decisions, actions, parked, public open questions — NEVER private answers). */
  async function buildPreview(
    workspace: string,
    meeting: MeetingRecord,
    described: NonNullable<Awaited<ReturnType<NonNullable<MeetingMinutesSource["describe"]>>>>,
  ): Promise<MeetingMinutesPostPreview> {
    const ownerIds = described.items
      .filter((item) => item.kind === "action")
      .map((item) => item.assigneeId ?? item.suggestedOwner?.user)
      .filter((id): id is string => Boolean(id));
    const names = await resolveNames(workspace, ownerIds);
    const decisions = described.items.filter((item) => item.kind === "decision").map((item) => item.text);
    const actionItems = described.items
      .filter((item) => item.kind === "action")
      .map((item) => {
        const owner = item.assigneeId ?? item.suggestedOwner?.user;
        const dueDate = item.dueDate ?? (item.dueCleared ? undefined : item.suggestedDue?.date);
        return {
          text: item.text,
          ...(owner ? { owner, ownerName: names.get(owner) ?? owner } : {}),
          ...(dueDate ? { dueDate } : {}),
          ...(item.acceptedInMeeting ? { acceptedInMeeting: true } : {}),
        };
      });
    const parkedItems = described.parkedItems?.map((p) => ({
      text: p.text,
      ...(p.raisedByName ? { raisedByName: p.raisedByName } : {}),
    }));
    const openQuestions = described.openQuestions?.map((q) => ({
      question: q.question,
      ...(q.askedBy?.name ? { askedByName: q.askedBy.name } : {}),
    }));
    return {
      title: meeting.title || meeting.code,
      decisions,
      actionItems,
      ...(parkedItems?.length ? { parkedItems } : {}),
      ...(openQuestions?.length ? { openQuestions } : {}),
    };
  }

  /** Resolves the host's Workspace Agent identity for labeling posts and reminders (WSA-031, AGH-004). */
  async function hostAgent(workspace: string, host: string) {
    const account = await options.accounts()?.forPerson(workspace, host);
    if (!account || !account.active || account.pausedAt !== undefined) return undefined;
    const face = (await options.feed?.()?.identity?.(workspace, host).catch(() => undefined))?.face;
    return { id: account.id, name: account.name, label: account.label, ...(face ? { face } : {}) };
  }

  /** Executes the actual Chat post-back once all standing, review, and document checks pass. */
  async function executePost(
    workspace: string,
    meeting: MeetingRecord,
    callId: string,
    summaryId: string,
    summaryRevision: number,
    conversation: string,
    thread: string | undefined,
    share: MinutesShareRole,
    reviewBeforePost: boolean,
    preview: MeetingMinutesPostPreview,
    existingFile: string | undefined,
    actorContext: ExecutionContext,
    existingCreatedAt?: number,
  ): Promise<MinutesPostRecord> {
    const postsPort = options.conversationPosts();
    if (!postsPort) {
      throw new WorkspaceError("not_configured", "Chat is unavailable, so minutes cannot be posted to the conversation.");
    }
    const hostCtx = await hostContextFor(workspace, meeting.host);
    if (!hostCtx) {
      throw new WorkspaceError("forbidden", "The meeting host is no longer an active member of this organization.");
    }
    const agent = await hostAgent(workspace, meeting.host);
    if (!agent) {
      throw new WorkspaceError("precondition_failed", "The host has no active Workspace Agent to post the minutes.");
    }
    const file = await ensureMinutesDocument(hostCtx, summaryId, summaryRevision, existingFile);
    if (!file) {
      throw new WorkspaceError("not_configured", "Office is unavailable to create the shared minutes document.");
    }
    const text = formatMinutesPostText(preview);
    const deterministicId = "meet-minutes-" + createHash("sha256").update(`${workspace}:${meeting.id}:${summaryId}`).digest("hex").slice(0, 40);
    const posted = await postsPort.postMinutes({
      workspace,
      conversation,
      ...(thread ? { thread } : {}),
      id: deterministicId,
      host: meeting.host,
      agent: { id: agent.id, name: agent.label, ...(agent.face ? { face: agent.face } : {}) },
      text,
      file,
      share,
      meetId: meeting.id,
    });
    const at = now();
    const record: MinutesPostRecord = {
      workspace,
      summary: summaryId,
      meeting: meeting.id,
      call: callId,
      conversation: posted.conversation,
      ...(posted.thread ? { thread: posted.thread } : {}),
      host: meeting.host,
      state: "posted",
      share: posted.share,
      reviewBeforePost,
      file: posted.file,
      message: posted.messageId,
      summaryRevision,
      preview,
      createdAt: existingCreatedAt ?? at,
      updatedAt: at,
      postedAt: at,
    };
    await repository.putMinutesPost(record);
    await events?.publish(actorContext, "meet.minutes.posted", {
      meeting: meeting.id,
      call: callId,
      summary: summaryId,
      conversation: record.conversation,
      ...(record.thread ? { thread: record.thread } : {}),
      message: record.message!,
      file: record.file!,
      share: record.share,
    }, { subject: meeting.id });
    return record;
  }

  /**
   * Automatic post-meeting handler when `minutes.summary.ready` fires:
   * 1. Proposes action items with a clear owner as pending to-dos (AGH-182, Owner Decision #9) and registers follow-ups (AGH-183).
   * 2. Posts the ONE set of minutes back to the linked conversation (or holds for "show me first" review) (AGH-180, Owner Decision #10).
   */
  async function handleMinutesReady(workspace: string, summaryId: string) {
    if (!await options.isOn(workspace)) return;
    const key = `${workspace}:${summaryId}`;
    const running = inFlight.get(key);
    if (running) return running;
    const work = (async () => {
      const minutesSource = options.minutesSource();
      if (!minutesSource?.describe || !calls.originOf) return;
      const described = await minutesSource.describe(workspace, summaryId).catch(() => undefined);
      if (!described) return;
      const origin = await calls.originOf(workspace, described.call).catch(() => undefined);
      if (!origin || origin.type !== MEETING_ORIGIN) return;
      const meeting = await repository.meeting(workspace, origin.id);
      if (!meeting) return;

      const hostCtx = await hostContextFor(workspace, meeting.host);
      const cfg = await options.settings(workspace);

      // Respect AGH-004 durably BEFORE BOTH agent-driven follow-up registration and automatic minutes posting:
      // if the hosting appointment for this call was explicitly revoked/stopped, do neither.
      if (await isRevoked(workspace, described.call)) {
        if (meeting.conversation) {
          const existingPost = await repository.minutesPost(workspace, summaryId);
          if (existingPost?.state !== "posted") {
            const at = now();
            await repository.putMinutesPost({
              workspace,
              summary: summaryId,
              meeting: meeting.id,
              call: described.call,
              conversation: meeting.conversation.id,
              ...(meeting.conversation.thread ? { thread: meeting.conversation.thread } : {}),
              host: meeting.host,
              state: "skipped",
              share: meeting.postMinutes?.share ?? "viewer",
              reviewBeforePost: Boolean(meeting.postMinutes?.reviewBeforePost),
              summaryRevision: described.revision,
              error: "Hosting appointment was revoked.",
              createdAt: existingPost?.createdAt ?? at,
              updatedAt: at,
            });
          }
        }
        return;
      }

      // 1. Propose action items that have an explicit owner as pending to-dos (AGH-182, CAL-010: NEVER ownerless!)
      //    and register action-item follow-ups (AGH-183).
      const ownedActions = (described.actions ?? []).filter((action) => Boolean(action.owner));
      const todosPort = options.meetingTodos();
      if (hostCtx && todosPort && ownedActions.length > 0 && await todosPort.enabled(hostCtx).catch(() => false)) {
        try {
          await todosPort.propose(hostCtx, summaryId, async () => ownedActions);
          const at = now();
          for (const action of ownedActions) {
            const owner = action.owner!;
            const existing = await repository.actionFollowupByTodo(workspace, action.id);
            if (existing && existing.state !== "following") continue;
            const endMs = dueEndMs(action.due, meeting.timeZone);
            const followUntil = (endMs ?? at) + cfg.followUpDays * DAY;
            const followup: ActionFollowupRecord = existing ? {
              ...existing,
              title: action.title.trim().slice(0, 1024),
              ...(action.due ? { dueDate: action.due } : {}),
              followUntil,
              updatedAt: at,
            } : {
              id: "fu-" + createHash("sha256").update(`${workspace}:${meeting.id}:${action.id}`).digest("hex").slice(0, 32),
              workspace,
              meeting: meeting.id,
              call: described.call,
              summary: summaryId,
              todoId: action.id,
              host: meeting.host,
              owner,
              title: action.title.trim().slice(0, 1024),
              ...(action.due ? { dueDate: action.due } : {}),
              state: "following",
              followUntil,
              createdAt: at,
              updatedAt: at,
            };
            await repository.putActionFollowup(followup);
            if (endMs !== undefined) {
              const remindAt = endMs - cfg.reminderLeadHours * HOUR;
              await scheduleFollowupCheck(workspace, followup, remindAt, "due");
              await scheduleFollowupCheck(workspace, followup, endMs + 1000, "overdue");
              await scheduleFollowupCheck(workspace, followup, followUntil + 1000, "expire");
            }
          }
        } catch (error) {
          log(error, "Proposing meeting action items or registering follow-ups failed");
        }
      }

      // 2. Post minutes back to the meeting's linked conversation (AGH-180, Owner Decision #10, HAT-61).
      if (!meeting.conversation) return;
      const existingPost = await repository.minutesPost(workspace, summaryId);
      if (existingPost?.state === "posted") return; // Strictly idempotent!
      if (!hostCtx) return;

      const agent = await hostAgent(workspace, meeting.host);
      if (!agent) return;

      const preview = await buildPreview(workspace, meeting, described);
      const reviewBeforePost = Boolean(meeting.postMinutes?.reviewBeforePost);
      const share: MinutesShareRole = meeting.postMinutes?.share ?? "viewer";

      if (reviewBeforePost) {
        // Owner Decision #10: "show me first" holds the post until the host reviews & approves in person.
        if (existingPost?.state === "pending_review" && existingPost.summaryRevision === described.revision) return;
        const file = await ensureMinutesDocument(hostCtx, summaryId, described.revision, described.document).catch(() => described.document);
        const at = now();
        const held: MinutesPostRecord = {
          workspace,
          summary: summaryId,
          meeting: meeting.id,
          call: described.call,
          conversation: meeting.conversation.id,
          ...(meeting.conversation.thread ? { thread: meeting.conversation.thread } : {}),
          host: meeting.host,
          state: "pending_review",
          share,
          reviewBeforePost: true,
          ...(file ? { file } : {}),
          summaryRevision: described.revision,
          preview,
          createdAt: existingPost?.createdAt ?? at,
          updatedAt: at,
        };
        await repository.putMinutesPost(held);
        await notifications?.notify(hostCtx, {
          recipients: [meeting.host],
          includeActor: true,
          app: "meet",
          category: "minutes",
          key: `meet:minutes-review:${summaryId}:${described.revision}`,
          resource: { type: MEETING_ORIGIN, id: meeting.id },
          link: `/#/meet/${meeting.code}`,
          title: { id: "meet.notify.minutesReview", params: { title: meeting.title || meeting.code } },
        });
        await events?.publish(hostCtx, "meet.minutes.held", {
          meeting: meeting.id,
          call: described.call,
          summary: summaryId,
          conversation: held.conversation,
          ...(held.thread ? { thread: held.thread } : {}),
        }, { subject: meeting.id });
        return;
      }

      try {
        await executePost(
          workspace,
          meeting,
          described.call,
          summaryId,
          described.revision,
          meeting.conversation.id,
          meeting.conversation.thread,
          share,
          false,
          preview,
          described.document,
          hostCtx,
          existingPost?.createdAt,
        );
      } catch (error) {
        const at = now();
        await repository.putMinutesPost({
          workspace,
          summary: summaryId,
          meeting: meeting.id,
          call: described.call,
          conversation: meeting.conversation.id,
          ...(meeting.conversation.thread ? { thread: meeting.conversation.thread } : {}),
          host: meeting.host,
          state: "failed",
          share,
          reviewBeforePost: false,
          summaryRevision: described.revision,
          preview,
          error: error instanceof Error ? error.message : String(error),
          createdAt: existingPost?.createdAt ?? at,
          updatedAt: at,
        });
        log(error, "Posting meeting minutes back to linked conversation failed");
      }
    })();
    inFlight.set(key, work);
    try {
      await work;
    } finally {
      inFlight.delete(key);
    }
  }

  /** Evaluates one or more tracked follow-ups against the injectable clock and live to-do states (AGH-183, HAT-63, HAT-64). */
  async function evaluateFollowups(
    workspace: string,
    filter?: { meeting?: string; call?: string; followupId?: string },
  ): Promise<{ checked: number; reminded: number; overdue: number; ended: number }> {
    if (!await options.isOn(workspace)) return { checked: 0, reminded: 0, overdue: 0, ended: 0 };
    const rows = filter?.followupId
      ? [await repository.actionFollowup(workspace, filter.followupId)].filter((row): row is ActionFollowupRecord => Boolean(row))
      : await repository.actionFollowups(workspace, {
        ...(filter?.meeting ? { meeting: filter.meeting } : {}),
        ...(filter?.call ? { call: filter.call } : {}),
        state: "following",
      });
    const cfg = await options.settings(workspace);
    const todosPort = options.meetingTodos();
    const at = now();
    let checked = 0, reminded = 0, overdue = 0, ended = 0;

    for (const row of rows) {
      if (row.state !== "following") continue;
      checked++;
      const meeting = await repository.meeting(workspace, row.meeting);
      const zone = meeting?.timeZone ?? "UTC";
      const hostCtx = await hostContextFor(workspace, row.host);
      const agent = await hostAgent(workspace, row.host);

      // Check live to-do state first (HAT-64: completing or dismissing ends following immediately!).
      const liveTodo = await todosPort?.status?.(workspace, row.todoId).catch(() => undefined);
      if (liveTodo && (liveTodo.state === "done" || liveTodo.state === "dismissed")) {
        const reason = liveTodo.state === "done" ? "completed" : "dismissed";
        await repository.putActionFollowup({ ...row, state: reason, updatedAt: at });
        if (hostCtx) {
          await events?.publish(hostCtx, "meet.followup.stopped", {
            followup: row.id, meeting: row.meeting, todoId: row.todoId, reason,
          }, { subject: row.meeting });
        }
        ended++;
        continue;
      }

      // If the host is no longer active or their agent was paused, stop following (AGH-004).
      if (!hostCtx || !agent) {
        await repository.putActionFollowup({ ...row, state: "stopped", updatedAt: at });
        ended++;
        continue;
      }

      // Sync latest title / owner / dueDate from the live to-do if updated.
      const effectiveDueDate = liveTodo?.dueDate ?? row.dueDate;
      const effectiveOwner = liveTodo?.owner ?? row.owner;
      const effectiveTitle = liveTodo?.title ?? row.title;
      const dueEnd = liveTodo?.dueAt ?? dueEndMs(effectiveDueDate, zone);
      const followUntil = dueEnd !== undefined ? dueEnd + cfg.followUpDays * DAY : (row.followUntil ?? row.createdAt + cfg.followUpDays * DAY);

      // Follow-up window expired (section 8: default 30 days after due; HAT-64: nothing more is sent!).
      if (at > followUntil) {
        await repository.putActionFollowup({
          ...row, owner: effectiveOwner, title: effectiveTitle,
          ...(effectiveDueDate ? { dueDate: effectiveDueDate } : {}),
          state: "expired", followUntil, updatedAt: at,
        });
        await events?.publish(hostCtx, "meet.followup.stopped", {
          followup: row.id, meeting: row.meeting, todoId: row.todoId, reason: "expired",
        }, { subject: row.meeting });
        ended++;
        continue;
      }

      let updated: ActionFollowupRecord = {
        ...row,
        owner: effectiveOwner,
        title: effectiveTitle,
        ...(effectiveDueDate ? { dueDate: effectiveDueDate } : {}),
        followUntil,
      };
      let dirty = effectiveDueDate !== row.dueDate || effectiveOwner !== row.owner || effectiveTitle !== row.title || followUntil !== row.followUntil;

      if (dueEnd !== undefined) {
        const remindAt = dueEnd - cfg.reminderLeadHours * HOUR;
        // Overdue: atomically claim overdueNotifiedAt before notifying so concurrent checks never double-notify.
        if (at >= dueEnd && updated.overdueNotifiedAt === undefined) {
          const claimed = await repository.atomically(async (store) => {
            const latest = await store.actionFollowup(workspace, row.id);
            if (!latest || latest.state !== "following" || latest.overdueNotifiedAt !== undefined) return false;
            await store.putActionFollowup({
              ...latest,
              owner: effectiveOwner,
              title: effectiveTitle,
              ...(effectiveDueDate ? { dueDate: effectiveDueDate } : {}),
              followUntil,
              overdueNotifiedAt: at,
              updatedAt: at,
            });
            return true;
          });
          if (claimed) {
            const names = await resolveNames(workspace, [effectiveOwner]);
            const ownerName = names.get(effectiveOwner) ?? effectiveOwner;
            await notifications?.notify(hostCtx, {
              recipients: [row.host],
              includeActor: true,
              app: "meet",
              category: "reminder",
              key: `meet:followup:overdue:${row.id}`,
              resource: { type: MEETING_ORIGIN, id: row.meeting },
              link: `/#/calendar/tasks/item/${row.todoId}`,
              title: { id: "meet.notify.followupOverdue", params: { agent: agent.label, title: effectiveTitle, owner: ownerName, due: effectiveDueDate ?? "" } },
            });
            dirty = false;
            overdue++;
            await events?.publish(hostCtx, "meet.followup.overdue", {
              followup: row.id, meeting: row.meeting, todoId: row.todoId, host: row.host, owner: effectiveOwner,
            }, { subject: row.meeting });
          }
        } else if (at >= remindAt && at < dueEnd && updated.remindedBeforeAt === undefined) {
          // Pre-due private reminder to the owner (AGH-183, HAT-63): atomically claim remindedBeforeAt first.
          const ownerRoles = await memberships?.roles?.(workspace, [effectiveOwner]).catch(() => undefined);
          const ownerActive = !memberships || (ownerRoles?.has(effectiveOwner) && ownerRoles.get(effectiveOwner) !== "guest");
          if (ownerActive) {
            const claimed = await repository.atomically(async (store) => {
              const latest = await store.actionFollowup(workspace, row.id);
              if (!latest || latest.state !== "following" || latest.remindedBeforeAt !== undefined) return false;
              await store.putActionFollowup({
                ...latest,
                owner: effectiveOwner,
                title: effectiveTitle,
                ...(effectiveDueDate ? { dueDate: effectiveDueDate } : {}),
                followUntil,
                remindedBeforeAt: at,
                updatedAt: at,
              });
              return true;
            });
            if (claimed) {
              await notifications?.notify(hostCtx, {
                recipients: [effectiveOwner],
                includeActor: true,
                app: "meet",
                category: "reminder",
                key: `meet:followup:due:${row.id}`,
                resource: { type: MEETING_ORIGIN, id: row.meeting },
                link: `/#/calendar/tasks/item/${row.todoId}`,
                title: { id: "meet.notify.followupDue", params: { agent: agent.label, title: effectiveTitle, due: effectiveDueDate ?? "" } },
              });
              dirty = false;
              reminded++;
              await events?.publish(hostCtx, "meet.followup.reminded", {
                followup: row.id, meeting: row.meeting, todoId: row.todoId, owner: effectiveOwner,
              }, { subject: row.meeting });
            }
          }
        }
      }

      if (dirty) {
        await repository.atomically(async (store) => {
          const latest = await store.actionFollowup(workspace, row.id);
          if (!latest || latest.state !== "following") return;
          await store.putActionFollowup({
            ...latest,
            owner: effectiveOwner,
            title: effectiveTitle,
            ...(effectiveDueDate ? { dueDate: effectiveDueDate } : {}),
            followUntil,
            updatedAt: at,
          });
        });
      }
    }

    return { checked, reminded, overdue, ended };
  }

  /** Syncs a tracked follow-up immediately when its underlying to-do changes (completed, dismissed, confirmed, edited). */
  async function onTodoChanged(event: EventEnvelope) {
    const todoId = (event.data as { item?: string }).item;
    if (!todoId || !await options.isOn(event.workspace)) return;
    const row = await repository.actionFollowupByTodo(event.workspace, todoId);
    if (!row || row.state !== "following") return;
    const at = now();
    if (event.type === "todos.item.completed" || event.type === "todos.item.dismissed" || event.type === "todos.item.deleted") {
      const reason = event.type === "todos.item.completed" ? "completed" : "dismissed";
      await repository.putActionFollowup({ ...row, state: reason, updatedAt: at });
      const hostCtx = await hostContextFor(event.workspace, row.host);
      if (hostCtx) {
        await events?.publish(hostCtx, "meet.followup.stopped", {
          followup: row.id, meeting: row.meeting, todoId: row.todoId, reason,
        }, { subject: row.meeting });
      }
      return;
    }
    // Confirmed or changed: sync due date & owner atomically against the latest row so reminder timestamps are never clobbered.
    const live = await options.meetingTodos()?.status?.(event.workspace, todoId).catch(() => undefined);
    if (!live) return;
    const meeting = await repository.meeting(event.workspace, row.meeting);
    const cfg = await options.settings(event.workspace);
    const endMs = live.dueAt ?? dueEndMs(live.dueDate, meeting?.timeZone ?? "UTC");
    const updated = await repository.atomically(async (store) => {
      const latest = await store.actionFollowupByTodo(event.workspace, todoId);
      if (!latest || latest.state !== "following") return undefined;
      const followUntil = endMs !== undefined ? endMs + cfg.followUpDays * DAY : latest.followUntil;
      const next: ActionFollowupRecord = {
        ...latest,
        owner: live.owner,
        title: live.title,
        ...(live.dueDate ? { dueDate: live.dueDate } : {}),
        ...(followUntil !== undefined ? { followUntil } : {}),
        updatedAt: at,
      };
      await store.putActionFollowup(next);
      return next;
    });
    if (!updated) return;
    if (endMs !== undefined) {
      await scheduleFollowupCheck(event.workspace, updated, endMs - cfg.reminderLeadHours * HOUR, "due");
      await scheduleFollowupCheck(event.workspace, updated, endMs + 1000, "overdue");
      if (updated.followUntil !== undefined) await scheduleFollowupCheck(event.workspace, updated, updated.followUntil + 1000, "expire");
    }
  }

  /** Live follow-up statuses for a meeting's previous action items, injected into the next occurrence's agenda opening (AGH-183, HAT-63). */
  async function followupStatusesForMeeting(workspace: string, meetingId: string) {
    const rows = await repository.actionFollowups(workspace, { meeting: meetingId });
    const meeting = await repository.meeting(workspace, meetingId);
    const zone = meeting?.timeZone ?? "UTC";
    const todosPort = options.meetingTodos();
    const at = now();
    const map = new Map<string, { todoId: string; status: "pending" | "open" | "done" | "overdue" | "dismissed" }>();
    for (const row of rows) {
      const live = await todosPort?.status?.(workspace, row.todoId).catch(() => undefined);
      let status: "pending" | "open" | "done" | "overdue" | "dismissed" = live?.state ?? (row.state === "completed" ? "done" : row.state === "dismissed" ? "dismissed" : "open");
      const dueEnd = live?.dueAt ?? dueEndMs(live?.dueDate ?? row.dueDate, zone);
      if (status === "open" && dueEnd !== undefined && at >= dueEnd) status = "overdue";
      map.set(row.title.trim().toLowerCase(), { todoId: row.todoId, status });
    }
    return map;
  }

  /* ---- Capabilities ---- */

  const postMinutesCap: Capability<{ meeting?: string; call?: string; summary?: string; conversation?: string; thread?: string; share?: MinutesShareRole }, { post: MeetingMinutesPostView }> = {
    definition: callAfterMeetingCapabilities.postMinutes,
    async run(input, context) {
      // Approving or manually posting minutes into a conversation is the host's own act in person (Owner Decision #10).
      if (namesAgent(context)) {
        throw new WorkspaceError("forbidden", "An agent cannot approve or manually trigger minutes posting on the host's behalf.");
      }
      if (!personInPerson(context)) {
        throw new WorkspaceError("forbidden", "Only the meeting host acting in person may review and post minutes to the conversation.");
      }

      let lookupExisting: MinutesPostRecord | undefined;
      if (input.summary) {
        if (isRevokedSentinel(input.summary)) {
          throw new WorkspaceError("not_found", "These meeting minutes are not ready or are unavailable.");
        }
        lookupExisting = await repository.minutesPost(context.workspace, input.summary);
      } else if (input.call) {
        lookupExisting = (await repository.minutesPosts(context.workspace, { call: input.call, limit: 10 })).find((row) => !isRevokedSentinel(row.summary));
      } else if (input.meeting) {
        lookupExisting = (await repository.minutesPosts(context.workspace, { meeting: input.meeting, limit: 10 })).find((row) => !isRevokedSentinel(row.summary));
      }

      const summaryId = input.summary ?? lookupExisting?.summary;
      if (!summaryId || isRevokedSentinel(summaryId)) {
        throw new WorkspaceError("not_found", "No ready meeting minutes were found to post.");
      }

      const minutesSource = options.minutesSource();
      const described = await minutesSource?.describe?.(context.workspace, summaryId);
      if (!described) {
        throw new WorkspaceError("not_found", "These meeting minutes are not ready or are unavailable.");
      }

      // Always bind authorization strictly to the summary's own call & meeting origin (prevents cross-meeting IDOR).
      const origin = await calls.originOf?.(context.workspace, described.call);
      const originMeetingId = origin?.type === MEETING_ORIGIN ? origin.id : undefined;
      if (!originMeetingId) {
        throw new WorkspaceError("not_found", "No meeting is linked to these minutes.");
      }
      if (input.meeting && input.meeting !== originMeetingId) {
        throw new WorkspaceError("not_found", "These meeting minutes do not belong to the specified meeting.");
      }
      if (input.call && input.call !== described.call) {
        throw new WorkspaceError("not_found", "These meeting minutes do not belong to the specified call.");
      }
      const meeting = await repository.meeting(context.workspace, originMeetingId);
      if (!meeting) throw new WorkspaceError("not_found", "This meeting is unavailable.");
      if (meeting.host !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the meeting's host may approve or post its minutes to a conversation.");
      }

      const existing = lookupExisting?.summary === summaryId ? lookupExisting : await repository.minutesPost(context.workspace, summaryId);

      // Strictly idempotent: if already posted, return existing post without duplicating.
      if (existing?.state === "posted") {
        return { post: postViewOf(existing) };
      }

      const conversation = input.conversation ?? existing?.conversation ?? meeting.conversation?.id;
      const thread = input.thread ?? (input.conversation ? undefined : (existing?.thread ?? meeting.conversation?.thread));
      if (!conversation) {
        throw new WorkspaceError("invalid_input", "Link a Chat conversation to this meeting or pass a conversation id before posting minutes.");
      }

      const postsPort = options.conversationPosts();
      if (!postsPort || !await postsPort.canLink(context, conversation, thread)) {
        throw new WorkspaceError("forbidden", "You must be an active member of this unencrypted conversation to post minutes there.");
      }

      const share: MinutesShareRole = input.share ?? existing?.share ?? meeting.postMinutes?.share ?? "viewer";
      const preview = await buildPreview(context.workspace, meeting, described);
      const posted = await executePost(
        context.workspace,
        meeting,
        described.call,
        summaryId,
        described.revision,
        conversation,
        thread,
        share,
        Boolean(existing?.reviewBeforePost ?? meeting.postMinutes?.reviewBeforePost),
        preview,
        existing?.file ?? described.document,
        context,
        existing?.createdAt,
      );
      return { post: postViewOf(posted) };
    },
  };

  const minutesStatusCap: Capability<{ meeting?: string; call?: string; summary?: string }, { posts: MeetingMinutesPostView[] }> = {
    definition: callAfterMeetingCapabilities.minutesStatus,
    async run(input, context) {
      const isAdmin = context.role === "owner" || context.role === "admin";
      if (input.summary) {
        if (isRevokedSentinel(input.summary)) return { posts: [] };
        const found = await repository.minutesPost(context.workspace, input.summary);
        if (!found) return { posts: [] };
        const meeting = await repository.meeting(context.workspace, found.meeting);
        if (!meeting || !(isAdmin || meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id) || meeting.invitees.includes(context.actor.id))) {
          throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
        }
        const projected = await projectPostForCaller(context, found, meeting, isAdmin);
        if (!projected) {
          if (context.role === "guest") throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
          return { posts: [] };
        }
        return { posts: [projected] };
      }
      if (input.meeting) {
        const meeting = await repository.meeting(context.workspace, input.meeting);
        if (!meeting || !(isAdmin || meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id) || meeting.invitees.includes(context.actor.id))) {
          throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
        }
      }
      const rows = await repository.minutesPosts(context.workspace, {
        ...(input.meeting ? { meeting: input.meeting } : {}),
        ...(input.call ? { call: input.call } : {}),
      });
      const visible: MeetingMinutesPostView[] = [];
      for (const row of rows) {
        if (isRevokedSentinel(row.summary)) continue;
        const meeting = await repository.meeting(context.workspace, row.meeting);
        if (meeting && (isAdmin || meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id) || meeting.invitees.includes(context.actor.id))) {
          const projected = await projectPostForCaller(context, row, meeting, isAdmin);
          if (projected) visible.push(projected);
        }
      }
      return { posts: visible };
    },
  };

  const followupListCap: Capability<{ meeting?: string; call?: string; state?: ActionFollowupRecord["state"] }, { followups: ActionFollowupView[] }> = {
    definition: callAfterMeetingCapabilities.followupList,
    async run(input, context) {
      const isAdmin = context.role === "owner" || context.role === "admin";
      const rows = await repository.actionFollowups(context.workspace, {
        ...(input.meeting ? { meeting: input.meeting } : {}),
        ...(input.call ? { call: input.call } : {}),
        ...(input.state ? { state: input.state } : {}),
      });
      const allowed: ActionFollowupRecord[] = [];
      for (const row of rows) {
        if (isAdmin || row.host === context.actor.id || row.owner === context.actor.id) {
          allowed.push(row);
          continue;
        }
        const meeting = await repository.meeting(context.workspace, row.meeting);
        if (meeting && meeting.cohosts.includes(context.actor.id)) allowed.push(row);
      }
      const names = await resolveNames(context.workspace, allowed.map((row) => row.owner));
      const todosPort = options.meetingTodos();
      const at = now();
      const views: ActionFollowupView[] = [];
      for (const row of allowed) {
        const meeting = await repository.meeting(context.workspace, row.meeting);
        const live = await todosPort?.status?.(context.workspace, row.todoId).catch(() => undefined);
        const dueEnd = live?.dueAt ?? dueEndMs(live?.dueDate ?? row.dueDate, meeting?.timeZone ?? "UTC");
        const isOverdue = live?.state === "open" && dueEnd !== undefined && at >= dueEnd;
        views.push(followupViewOf(row, {
          ownerName: names.get(row.owner),
          ...(live ? { todoState: live.state, overdue: isOverdue } : {}),
        }));
      }
      return { followups: views };
    },
  };

  const followupCheckCap: Capability<{ meeting?: string; call?: string }, { checked: number; reminded: number; overdue: number; ended: number }> = {
    definition: callAfterMeetingCapabilities.followupCheck,
    async run(input, context) {
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests cannot run meeting action follow-up checks.");
      }
      const isAdmin = context.role === "owner" || context.role === "admin";
      let callMeetingId: string | undefined;
      if (input.call) {
        const origin = await calls.originOf?.(context.workspace, input.call);
        if (!origin || origin.type !== MEETING_ORIGIN) {
          throw new WorkspaceError("not_found", "This call is unavailable to you.");
        }
        if (input.meeting && input.meeting !== origin.id) {
          throw new WorkspaceError("not_found", "This call does not belong to the specified meeting.");
        }
        callMeetingId = origin.id;
      }
      const scopedMeetingId = input.meeting ?? callMeetingId;
      if (scopedMeetingId) {
        const meeting = await repository.meeting(context.workspace, scopedMeetingId);
        if (!meeting || !(isAdmin || meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id) || meeting.invitees.includes(context.actor.id))) {
          throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
        }
        return evaluateFollowups(context.workspace, {
          meeting: scopedMeetingId,
          ...(input.call ? { call: input.call } : {}),
        });
      }
      if (!isAdmin) {
        throw new WorkspaceError("forbidden", "Only an organization administrator can evaluate follow-ups across all meetings; pass a meeting or call id.");
      }
      return evaluateFollowups(context.workspace, {});
    },
  };

  const followupMuteCap: Capability<{ followup?: string; meeting?: string }, { stopped: number }> = {
    definition: callAfterMeetingCapabilities.followupMute,
    async run(input, context) {
      if (!input.followup && !input.meeting) {
        throw new WorkspaceError("invalid_input", "Name a follow-up id or a meeting id.");
      }
      const targets = input.followup
        ? [await repository.actionFollowup(context.workspace, input.followup)].filter((r): r is ActionFollowupRecord => Boolean(r))
        : await repository.actionFollowups(context.workspace, { meeting: input.meeting, state: "following" });

      const at = now();
      let stopped = 0;
      for (const row of targets) {
        if (row.state !== "following") continue;
        const isOwner = row.owner === context.actor.id;
        const isHost = row.host === context.actor.id || context.role === "owner" || context.role === "admin";
        if (!isOwner && !isHost) continue;
        const nextState = isOwner && !isHost ? "muted" : (isOwner ? "muted" : "stopped");
        await repository.putActionFollowup({ ...row, state: nextState, updatedAt: at });
        stopped++;
        // WSA-031: when the owner tells the host's agent to stop reminding them, the host is told.
        if (nextState === "muted" && row.host !== row.owner) {
          const agent = await hostAgent(context.workspace, row.host);
          const names = await resolveNames(context.workspace, [row.owner]);
          await notifications?.notify(context, {
            recipients: [row.host],
            app: "meet",
            category: "reminder",
            key: `meet:followup:muted:${row.id}`,
            resource: { type: MEETING_ORIGIN, id: row.meeting },
            title: { id: "meet.notify.followupMuted", params: { owner: names.get(row.owner) ?? row.owner, agent: agent?.label ?? "Workspace Agent", title: row.title } },
          });
        }
        await events?.publish(context, "meet.followup.stopped", {
          followup: row.id, meeting: row.meeting, todoId: row.todoId, reason: nextState,
        }, { subject: row.meeting });
      }
      if (input.followup && stopped === 0) {
        const found = await repository.actionFollowup(context.workspace, input.followup);
        if (!found || (found.owner !== context.actor.id && found.host !== context.actor.id && context.role !== "owner" && context.role !== "admin")) {
          throw new WorkspaceError("not_found", "No such follow-up was found.");
        }
      }
      return { stopped };
    },
  };

  /* ---- CALL_MEETING_INFO port for Copilot absent-invitee recaps (AGH-181) ---- */
  const meetingInfoPort: CallMeetingInfo = {
    async forCall(workspace, call) {
      const origin = await calls.originOf?.(workspace, call);
      if (!origin || origin.type !== MEETING_ORIGIN) return undefined;
      const meeting = await repository.meeting(workspace, origin.id);
      if (!meeting) return undefined;
      const posts = await repository.minutesPosts(workspace, { call, limit: 10 });
      const minutesFile = posts.find((row) => !isRevokedSentinel(row.summary))?.file;
      return {
        meeting: meeting.id,
        ...(meeting.title ? { title: meeting.title } : {}),
        host: meeting.host,
        invitees: [...new Set([...meeting.cohosts, ...meeting.invitees])].filter((id) => id !== meeting.host),
        ...(meeting.conversation ? { conversation: meeting.conversation } : {}),
        ...(minutesFile ? { minutesFile } : {}),
        ...(meeting.autoCapture ? { autoCapture: meeting.autoCapture } : {}),
      };
    },
  };

  return {
    capabilities: [postMinutesCap, minutesStatusCap, followupListCap, followupCheckCap, followupMuteCap] as Capability[],
    handleMinutesReady,
    evaluateFollowups,
    onTodoChanged,
    markRevoked,
    clearRevoked,
    followupStatusesForMeeting,
    meetingInfoPort,
  };
}
