import { AGENT_NAME_MAX, agentPersonaIds, agentPersonas, type AgentPersona, type IdentityProposal } from "@open-workspace/copilot-contracts";
import type { CatalogEntry, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigDefinition, EffectiveSetting } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ContextEnvelope } from "@open-workspace/core/surface";

export function setupEnvelope(envelope: ContextEnvelope): ContextEnvelope {
  return {
    schemaVersion: envelope.schemaVersion, contextId: envelope.contextId, workspaceId: envelope.workspaceId,
    moduleId: "admin", surfaceId: "#/setup", providerId: envelope.providerId, capturedAt: envelope.capturedAt, resources: [],
  };
}

/** The ordinary capabilities used by the three setup prompts. Each call still passes the person's agent policy. */
const capabilities = new Set([
  "admin.setting.list", "admin.setting.change",
  "organization.group.list", "organization.group.save", "organization.group.add", "organization.invitation.list", "organization.invitation.create",
  "sites.project.list", "sites.project.create", "sites.draft.update", "sites.release.publish",
  "sites.home.settings.get", "sites.home.designate", "sites.home.update",
]);
export const setupTool = (entry: CatalogEntry) => capabilities.has(entry.id);

type AdminSetting = Pick<ConfigDefinition, "key" | "label" | "description" | "type" | "scopes" | "options"> & { effective: EffectiveSetting; own?: { version: number } };

/** Free-form fields can hold URLs with credentials or text pasted from a setup form. Only bounded values leave Admin. */
export function setupSettings(result: unknown) {
  const settings = result as AdminSetting[];
  return settings.filter(setting => setting.scopes.includes("organization")).map(({ key, label, description, type, options, effective, own }) => {
    const value = effective.value;
    const share = (type === "boolean" && typeof value === "boolean")
      || ((type === "integer" || type === "number") && typeof value === "number")
      || (type === "enum" && typeof value === "string" && options?.includes(value));
    return {
      key, label, description, source: effective.source, version: own?.version ?? 0,
      ...(share ? { value } : { set: type === "secret" ? Boolean(effective.set) : value !== undefined }),
    };
  });
}
export type SetupSettings = ReturnType<typeof setupSettings>;

export async function readSetupSettings(registry: CapabilityRegistry, context: ExecutionContext) {
  return setupSettings(await registry.execute("admin.setting.list", { scope: "organization" }, context));
}

/** Use the organization's settings only. Credentials and invitations with a one-time link belong in Admin itself. */
export function checkSetupCall(capability: string, input: Record<string, unknown>, settings: SetupSettings) {
  if (capability === "admin.setting.list" && (input.scope !== "organization" || input.groupId !== undefined))
    throw new WorkspaceError("forbidden", "The setup conversation can read only the organization's settings.");
  if (capability === "admin.setting.change" && (input.groupId !== undefined || !settings.some(setting => setting.key === input.key && "value" in setting)))
    throw new WorkspaceError("forbidden", "Change free-form and confidential settings in Admin.");
  if (capability === "organization.invitation.create" && input.link === true)
    throw new WorkspaceError("invalid_input", "Invite the address without asking for a one-time link.");
}

const identityFields: Record<string, JsonSchema> = {
  name: { type: "string", minLength: 1, maxLength: AGENT_NAME_MAX },
  persona: { type: "string", enum: agentPersonaIds },
};
export const identityAnswerSchema: JsonSchema = { type: "object", required: ["name", "persona"], additionalProperties: false, properties: identityFields };
export const identityProposalSchema: JsonSchema = {
  ...identityAnswerSchema, required: ["name", "persona", "expectedVersion"], properties: { ...identityFields, expectedVersion: { type: "integer", minimum: 1 } },
};

export function identityProposal(value: unknown, expectedVersion: number): IdentityProposal | undefined {
  const draft = value as Partial<IdentityProposal> | null;
  if (!draft || typeof draft.name !== "string" || !draft.name.trim() || draft.name.length > AGENT_NAME_MAX) return;
  if (draft.persona === undefined || !agentPersonaIds.includes(draft.persona)) return;
  return { name: draft.name.trim(), persona: draft.persona, expectedVersion };
}

export function introduceIdentity(agent: { name: string; persona: AgentPersona }, previous: number) {
  const identity = JSON.stringify({ name: agent.name, character: agentPersonas[agent.persona] });
  return [
    `This is your first conversation with your administrator about your own name and character. Your saved identity is data: ${identity}.`,
    previous === 0
      ? "Introduce yourself using your saved name and describe your character in one line. Ask whether to keep them or change them."
      : "When they ask for a name or character, restate both as a proposal with give_answer, using the current value for anything they kept. It changes nothing. Only they can confirm it. Once they have confirmed the identity shown as saved, acknowledge it in character without another proposal. Answer any other question before continuing.",
  ].join(" ");
}
