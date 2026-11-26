import { platformMentionReply, type DelegatedPlatformMention } from "@open-workspace/core/chat-platform-grants";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { platformAgentRunTask, platformAgentRunTaskSchema, type PlatformAgentRunTask } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import { EVENTS } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { reportPlatformRun } from "./chat-platform-agent-updates.ts";
import { CHAT_PLATFORM_REPOSITORY, type ChatPlatformRepository } from "./chat-platform-repository.ts";

export const platformAgentRunServices = [AGENT_RUNS, MEMBERSHIPS];
const verifiedMention = Symbol("received platform mention");
const signedOnly = "Only Identity's signed mention hand-over can start this task.";

async function linkedMention(store: ChatPlatformRepository, workspace: string, input: PlatformAgentRunTask, account: string, client: string) {
  const row = await store.installation(workspace, input.installationId);
  if (row?.state !== "active" || (row.grantRequest && row.grantRequest.client !== client)) return;
  const receipt = await store.delivery(row.id, input.deliveryId);
  const mention = receipt?.mention;
  if (receipt?.state !== "handed" || receipt.outcome !== "mention" || !mention || mention.installation !== row.installation
    || mention.speaker.platform !== row.platform || mention.deliveryId !== input.deliveryId) return;
  const links = await store.links(workspace, account);
  if (!links.some(link => link.revokedAt === undefined && link.speaker.platform === mention.speaker.platform
    && link.speaker.workspace === mention.speaker.workspace && link.speaker.user === mention.speaker.user)) return;
  return { row, mention };
}

export function registerPlatformAgentRuns(_context: ServerContext, services: Services, running: RunningModule) {
  const store = services.find(CHAT_PLATFORM_REPOSITORY), platforms = services.find(CHAT_PLATFORMS);
  const events = services.find(EVENTS), tasks = services.find(TASKS), registry = services.find(CAPABILITIES);
  const identity = services.get(IDENTITY), runs = services.find(AGENT_RUNS), memberships = services.find(MEMBERSHIPS);
  if (!store || !platforms || !events || !tasks || !registry) return;

  const taskId = (input: PlatformAgentRunTask) => fingerprintOf(platformAgentRunTask, [input.installationId, input.deliveryId]);

  // The pipeline captures the speaker's grant ceiling at enqueue and rechecks it for each worker attempt.
  (running.capabilities ??= []).push({
    definition: {
      id: platformAgentRunTask, module: "identity", version: 1, kind: "command", execution: "inline", effect: "write",
      description: "Queue the linked speaker's Workspace Agent for a verified mention under their delegation to this bot.",
      channels: ["automation"], leftOut: { http: signedOnly, cli: signedOnly, mcp: signedOnly }, openWorld: false, idempotent: true,
      requires: { scopes: ["write"] }, acts: [platformMentionReply], input: { ...platformAgentRunTaskSchema, type: "object" }, output: { type: "string" },
    },
    resources(_input, as: ExecutionContext & { [verifiedMention]?: boolean }) {
      if (!as[verifiedMention] || !as.delegation) throw new WorkspaceError("forbidden", signedOnly);
      return [{ action: "read", resource: { workspace: as.workspace, type: platformMentionReply.resource, id: as.delegation.client } }];
    },
    async run({ installationId, deliveryId }, as) {
      const input = { installationId: installationId as string, deliveryId: deliveryId as string };
      const id = taskId(input);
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
      if (await tasks.get(taskId(input))) return;
      const original = await linkedMention(store, event.workspace, input, account, delegation.client);
      if (!original) return;
      const { speaker: outside, conversation, installation } = event.data as DelegatedPlatformMention;
      const { mention } = original;
      if (installation !== mention.installation || conversation !== mention.conversation || outside.platform !== mention.speaker.platform
        || outside.workspace !== mention.speaker.workspace || outside.user !== mention.speaker.user) return;
      const [speaker] = await memberships?.people(event.workspace, [account]) ?? [];
      if (!speaker) return;
      const principal = await identity.delegation?.(delegation.grant, speaker);
      if (principal?.kind !== "person" || principal.workspace?.id !== event.workspace || principal.via?.client !== delegation.client
        || principal.via.grant !== delegation.grant) return;
      const as = { ...contextFor(principal, "automation", event.requestid), correlationId: event.correlationid,
        causationId: event.id, [verifiedMention]: true };
      await registry.execute(platformAgentRunTask, input, as);
    },
  });

  tasks.define({
    kind: platformAgentRunTask, queue: "capabilities", description: "Run the speaker's Workspace Agent and deliver its updates to the original thread.",
    async run(input: PlatformAgentRunTask, run) {
      const { context } = run;
      if (!context.delegation) throw new WorkspaceError("forbidden", signedOnly);
      const original = await linkedMention(store, context.workspace, input, context.actor.id, context.delegation.client);
      if (!original) throw new WorkspaceError("forbidden", "This mention no longer has a linked speaker and active installation.");
      const connector = platforms.get(original.row.platform)?.connect(original.row.botUserId);
      if (!connector) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
      await reportPlatformRun(runs, run, tasks, store, original.row.id, connector, original.mention);
    },
  });
}
