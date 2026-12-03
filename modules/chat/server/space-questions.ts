import { CONVERSATION, MESSAGE } from "@open-workspace/chat-contracts";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { agentFaceSchema, type AgentFace } from "@open-workspace/core/agent-face";
import { knowledgeCapabilities, knowledgeGraphCapabilities, type KnowledgeAnswerInput } from "@open-workspace/core/knowledge";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { OrganizationGoals } from "@open-workspace/server-core/chat-posts";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import { sharedSpaceReader } from "@open-workspace/server-core/knowledge-query";
import type { ChatRepository } from "./repository.ts";
import type { Chat } from "./service.ts";

type Question = KnowledgeAnswerInput & Record<string, unknown> & { conversation: string; address: string };

export function spaceAgentHome(chat: Pick<Chat, "within">, accounts: ServiceAccounts | undefined, goals: () => OrganizationGoals | undefined): Capability {
  const text = { type: "string" };
  return {
    definition: { id: "chat.agent.home", module: "chat", version: 1, kind: "query", effect: "none", execution: "inline", idempotent: true,
      channels: ["http", "mcp", "cli", "automation"], openWorld: false, requires: { scopes: ["read"] }, acts: [{ act: "read", resource: CONVERSATION }],
      description: "List the configured organization agents an employee can ask from company home, with their current space addresses and appearances.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", required: ["spaces"], properties: { spaces: { type: "array", items: { type: "object", required: ["conversation", "space", "address", "name", "face"],
        properties: { conversation: text, space: text, address: text, name: text, face: agentFaceSchema } } } } },
    },
    async run(_input, context) {
      const spaces: { conversation: string; space: string; address: string; name: string; face: AgentFace }[] = [];
      if (context.actor.kind !== "person" || context.actor.agent || context.delegation || context.role === "guest") return { spaces };
      for (const { account, conversation } of await accounts?.homeSpaces?.(context.workspace) ?? []) {
        try {
          const current = await chat.within(context, conversation);
          const agent = await goals()?.home(context.workspace, conversation, account);
          if (agent) spaces.push({ conversation, space: current.conversation.name, ...agent });
        } catch (error) {
          if (!isWorkspaceError(error) || !["forbidden", "not_found"].includes(error.code)) throw error;
        }
      }
      return { spaces };
    },
  };
}

export function spaceQuestions(chat: Pick<Chat, "within" | "appAudience">, repository: ChatRepository,
  goals: () => OrganizationGoals | undefined, answers: () => SharedFileAnswers | undefined, sourcesOnly = false): Capability<Question> {
  const definition = sourcesOnly ? knowledgeCapabilities.search : knowledgeGraphCapabilities.answer;
  const options = knowledgeGraphCapabilities.answer.input.properties;
  return {
    definition: {
      ...definition, id: sourcesOnly ? "chat.agent.sources" : "chat.agent.ask", module: "chat",
      description: sourcesOnly ? "Search the sources currently shared with this Chat space and its agent. Returns source locations without a model call." : "Ask the selected organization agent a private question inside its shared Chat space. Cites readable shared files and, when the space permits it, messages visible to every current member.",
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }, { act: "read", resource: MESSAGE }, { act: "read", resource: "drive.file", reaches: ["outside"] }, ...sourcesOnly ? [] : [{ act: "spend", resource: "models.use" }]],
      input: { type: "object", additionalProperties: false, required: ["conversation", "address", "question"], properties: {
        module: options.module, type: options.type, person: options.person, field: options.field, from: options.from, to: options.to, limit: options.limit,
        ...(sourcesOnly ? {} : { evidence: options.evidence, ranking: options.ranking }),
        conversation: { type: "string", minLength: 1 }, address: { type: "string", minLength: 1 },
        question: { type: "string", minLength: 1, maxLength: 4096 },
      } },
    },
    async run({ conversation, address, question, ...filters }, context, signal) {
      if (context.actor.kind !== "person" || context.actor.agent || context.delegation) throw new WorkspaceError("forbidden", "An employee in this space must ask the question.");
      if (!question.trim()) throw new WorkspaceError("invalid_input", "Enter a question.");
      const knowledge = answers();
      if (!knowledge) throw new WorkspaceError("not_enabled", "Knowledge answers are unavailable.");
      async function access() {
        const space = await chat.within(context, conversation);
        const service = space.conversation.kind === "space" && space.role !== "guest" && await goals()?.resolve(context.workspace, conversation, address);
        if (!service) throw new WorkspaceError("not_found", "This organization agent is unavailable in this space.");
        return { ...space, service };
      }
      const { service } = await access();
      const reader = sharedSpaceReader({ workspace: context.workspace, actor: { id: service.id, name: service.name, kind: "service" },
        scopes: ["read"], channel: context.channel, requestId: context.requestId, localization: context.localization });
      const shared: Parameters<SharedFileAnswers["answer"]>[2] = async candidates => {
        const current = await access();
        if (current.service.id !== service.id) throw new WorkspaceError("forbidden", "The space agent changed.");
        const wanted = candidates && new Set(candidates);
        const files = new Set<string>();
        let before: number | undefined;
        if (wanted?.size !== 0) {
          do {
            const page = await repository.withFiles(context.workspace, conversation, { from: current.member.firstPosition, before, limit: 100 });
            for (const message of page) for (const id of message.files) if (!wanted || wanted.has(id)) files.add(id);
            before = page.length === 100 && files.size !== wanted?.size ? page[page.length - 1].position : undefined;
          } while (before !== undefined);
        }
        // Rank visible cards first. Only matching files need a roster and Drive checks, once per file in this phase.
        let audience: Awaited<ReturnType<Chat["appAudience"]>> | undefined;
        const checked = new Map<string, boolean>();
        // A publication grant does not give the service account general access to Chat. A manager can share
        // this space's human-authored messages for answers; the employee and the current audience must read each one.
        const passages = current.conversation.settings.agentMessageAnswers && !current.conversation.encrypted ? {
          type: MESSAGE, place: { workspace: context.workspace, type: CONVERSATION, id: conversation }, reader: context,
          async readable(id: string) {
            const message = await repository.message(context.workspace, id);
            if (!message || message.conversation !== conversation || message.app || message.notice || message.removedAt) return false;
            audience ??= await chat.appAudience(context.workspace, current.conversation);
            return audience.readsMessage(message.position);
          },
        } : undefined;
        return { files, passages, async readable(id: string) {
          if (!files.has(id)) return false;
          const known = checked.get(id);
          if (known !== undefined) return known;
          audience ??= await chat.appAudience(context.workspace, current.conversation);
          const allowed = await audience.readable(id);
          checked.set(id, allowed);
          return allowed;
        } };
      };
      if (sourcesOnly) {
        if (!knowledge.search) throw new WorkspaceError("not_enabled", "Shared source search is unavailable.");
        return knowledge.search({ ...filters, query: question.trim(), ranking: "keyword" }, reader, shared);
      }
      return knowledge.answer(question.trim(), reader, shared, signal, service.persona, filters);
    },
  };
}
