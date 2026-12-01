import { CONVERSATION } from "@open-workspace/chat-contracts";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { agentFaceSchema, type AgentFace } from "@open-workspace/core/agent-face";
import { knowledgeGraphCapabilities } from "@open-workspace/core/knowledge";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { OrganizationGoals } from "@open-workspace/server-core/chat-posts";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { SharedFileAnswers } from "@open-workspace/server-core/knowledge";
import type { ChatRepository } from "./repository.ts";
import type { Chat } from "./service.ts";

type Question = { conversation: string; address: string; question: string };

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
  goals: () => OrganizationGoals | undefined, answers: () => SharedFileAnswers | undefined): Capability<Question> {
  return {
    definition: {
      ...knowledgeGraphCapabilities.answer, id: "chat.agent.ask", module: "chat",
      description: "Ask the selected organization agent a private question inside its shared Chat space. Returns cited passages only from files shared in the visible space history that the service account and current audience can read.",
      acts: [{ act: "read", resource: CONVERSATION, target: "conversation" }, { act: "read", resource: "drive.file", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      input: { type: "object", additionalProperties: false, required: ["conversation", "address", "question"], properties: {
        conversation: { type: "string", minLength: 1 }, address: { type: "string", minLength: 1 },
        question: { type: "string", minLength: 1, maxLength: 4096 },
      } },
    },
    async run({ conversation, address, question }, context, signal) {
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
      const reader: ExecutionContext = { workspace: context.workspace, actor: { id: service.id, name: service.name, kind: "service" },
        scopes: ["read"], channel: context.channel, requestId: context.requestId, localization: context.localization };
      return knowledge.answer(question.trim(), reader, async candidates => {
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
        return { files, async readable(id: string) {
          if (!files.has(id)) return false;
          const known = checked.get(id);
          if (known !== undefined) return known;
          audience ??= await chat.appAudience(context.workspace, current.conversation);
          const allowed = await audience.readable(id);
          checked.set(id, allowed);
          return allowed;
        } };
      }, signal, service.persona);
    },
  };
}
