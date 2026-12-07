import { platformMentionReply, type DelegatedPlatformMention } from "@open-workspace/core/chat-platform-grants";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformAgentRunTaskSchema, type PlatformAgentRunTask } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { askedInPerson, CAPABILITIES, contextFor, fingerprintOf } from "@open-workspace/server-core/capabilities";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import { EVENTS } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { RetryLater, TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { reportPlatformRun } from "./chat-platform-agent-updates.ts";
import { holdsReply, platformRunId, replyDestination } from "./chat-platform-deliveries.ts";
import { PLATFORM_GRANT_REPOSITORY } from "./chat-platform-grants-repository.ts";
import { CHAT_PRIVATE_SEND } from "./chat-platform-links.ts";
import { CHAT_PLATFORM_REPOSITORY, platformTaskInputHours } from "./chat-platform-repository.ts";
import { stopWaitingRun } from "./chat-platform-task-page.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export const platformAgentRunServices = [AGENT_RUNS, AGENT_ACCOUNTS, INSIDE_AGENT_FEED, MEMBERSHIPS, CONFIGURATION, { ...AI_FEEDBACK_PORT, lookup: "on-use" as const }];
const verifiedMention = Symbol("received platform mention");
const signedOnly = "Only Identity's signed mention hand-over can start this task.";

export function registerPlatformAgentRuns(server: ServerContext, services: Services, running: RunningModule) {
  const store = services.find(CHAT_PLATFORM_REPOSITORY), platforms = services.find(CHAT_PLATFORMS);
  const events = services.find(EVENTS), tasks = services.find(TASKS), registry = services.find(CAPABILITIES);
  const identity = services.get(IDENTITY), runs = services.find(AGENT_RUNS), memberships = services.find(MEMBERSHIPS);
  const grants = services.find(PLATFORM_GRANT_REPOSITORY);
  const agents = services.find(AGENT_ACCOUNTS);
  if (!store || !grants || !platforms || !events || !tasks || !registry) return;

  const clock = services.find(TIME), sendPrivate = services.find(CHAT_PRIVATE_SEND), settings = services.find(CONFIGURATION);
  const now = clock ? () => Date.parse(clock.now()) : Date.now;

  // The pipeline captures the speaker's grant ceiling at enqueue and rechecks it for each worker attempt.
  (running.capabilities ??= []).push({
    definition: {
      id: platformAgentRunTask, module: "identity", version: 1, kind: "command", execution: "inline", effect: "external",
      description: "Queue the linked speaker's Workspace Agent for a verified mention under their delegation to this bot.",
      channels: ["automation"], leftOut: { http: signedOnly, cli: signedOnly, mcp: signedOnly }, openWorld: true, idempotent: true,
      requires: { scopes: ["write"] }, acts: [{ ...platformMentionReply, reaches: ["outside"] }], input: { ...platformAgentRunTaskSchema, type: "object" }, output: { type: "string" },
    },
    resources({ installationId, deliveryId }, as: ExecutionContext & { [verifiedMention]?: boolean }) {
      if (!as[verifiedMention] || !as.delegation) throw new WorkspaceError("forbidden", signedOnly);
      return [{ action: "comment", resource: { workspace: as.workspace, type: platformMentionReply.resource, id: installationId + "/" + deliveryId } }];
    },
    async run({ installationId, deliveryId }, as) {
      const input = { installationId: installationId as string, deliveryId: deliveryId as string };
      const id = platformRunId(input.installationId, input.deliveryId);
      return (await tasks.enqueue(platformAgentRunTask, input, as, { id, idempotencyKey: id, priority: "interactive" })).id;
    },
  });

  events.subscribe({
    name: "identity.platform.agent", types: [chatPlatformEvents.mention.type],
    wants: event => Boolean((event.data as Partial<DelegatedPlatformMention>).delegation),
    async handle(event) {
      const { account, delegation, deliveryId } = event.data as Partial<DelegatedPlatformMention>;
      if (!account || !delegation || !deliveryId || !event.subject) return;
      const input = { installationId: event.subject, deliveryId };
      if (await tasks.get(platformRunId(input.installationId, input.deliveryId))) return;
      const [speaker] = await memberships?.people(event.workspace, [account]) ?? [];
      if (!speaker) return;
      const principal = await identity.delegation?.(delegation.grant, speaker);
      if (principal?.kind !== "person" || principal.workspace?.id !== event.workspace || principal.via?.client !== delegation.client
        || principal.via.grant !== delegation.grant) return;
      const as = { ...contextFor(principal, "automation", event.requestid), correlationId: event.correlationid,
        causationId: event.id, [verifiedMention]: true };
      const original = await store.atomically(tx => replyDestination(tx, grants, as, input.installationId, deliveryId));
      if (!original || !holdsReply(original.item, input.installationId, now())) return;
      const { speaker: outside, conversation, installation } = event.data as DelegatedPlatformMention;
      const { mention } = original;
      if (installation !== mention.installation || conversation !== mention.conversation || outside?.platform !== mention.speaker.platform
        || outside.workspace !== mention.speaker.workspace || outside.user !== mention.speaker.user) return;
      // The mention is the speaker's own asking, signed by their platform: they are not asked back whether to run it.
      await registry.execute(platformAgentRunTask, input, askedInPerson(as, fingerprintOf(platformAgentRunTask, input)));
    },
  });

  // A task that ended while it had given its worker back, cancelled from the task list, refused when it was woken or
  // out of attempts, leaves the run it followed waiting on its question: it is stopped here, as its person.
  events.subscribe({
    name: "identity.platform.agentEnd", types: ["workspace.task.failed", "workspace.task.cancelled"],
    wants: event => (event.data as { kind?: string }).kind === platformAgentRunTask,
    async handle(event) {
      const { id } = event.data as { id: string };
      const ended = await tasks.get(id);
      if (!ended || ended.kind !== platformAgentRunTask || ended.workspace !== event.workspace || ended.actor.kind !== "person") return;
      const person: ExecutionContext = { workspace: ended.workspace, actor: { id: ended.actor.id, name: ended.actor.name, kind: "person" },
        scopes: ["read", "write"], channel: "automation", requestId: event.id, taskId: id };
      await stopWaitingRun(runs, id, person);
    },
  });

  tasks.define({
    kind: platformAgentRunTask, queue: "capabilities", description: "Run the speaker's Workspace Agent and deliver its updates to the original thread.",
    // Each question the agent asks its person gives the attempt back while it waits, and counts as one.
    maxAttempts: 100,
    async run(input: PlatformAgentRunTask, run) {
      const { context } = run;
      if (!context.delegation || run.task.id !== platformRunId(input.installationId, input.deliveryId)) throw new WorkspaceError("forbidden", signedOnly);
      const original = await store.atomically(tx => replyDestination(tx, grants, context, input.installationId, input.deliveryId));
      if (!original || !holdsReply(original.item, input.installationId, now(), run.task.id)) throw new WorkspaceError("forbidden", "This mention no longer has a linked speaker and active installation.");
      const connector = platforms.get(original.row.platform)?.connect(original.row.botUserId);
      if (!connector) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
      const hours = await settings?.value<number>(platformTaskInputHours.key, { organization: context.workspace }) ?? platformTaskInputHours.default;
      try {
        await reportPlatformRun(runs, run, tasks, store, grants, now, original.row.id, connector, original.mention, server.config.url, hours * 3_600_000,
          agents, services.find(INSIDE_AGENT_FEED)?.identity, () => services.find(AI_FEEDBACK_PORT));
      } catch (error) {
        if (error instanceof RetryLater || !sendPrivate || !connector.supports.privateReplies) throw error;
        // Only a still-linked speaker whose item ended during this run receives a private consent notice.
        const notify = await store.atomically(async tx => {
          const current = await replyDestination(tx, grants, context, input.installationId, input.deliveryId);
          return current && !holdsReply(current.item, input.installationId, now(), run.task.id) &&
            await grants.claimLapseNotice(input.installationId, input.deliveryId);
        });
        if (notify) {
          const catalog = context.localization?.uiLocale === "zh-CN" ? chinese : english;
          const { conversation, thread, speaker } = original.mention;
          const request = connector.private({ conversation, thread }, speaker, catalog["identity.platformAgent.replyEnded"]);
          if (request.kind === "request") await sendPrivate(original.row, request, context.requestId);
        }
        throw error;
      }
    },
  });
}
