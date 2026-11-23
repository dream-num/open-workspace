import type { JsonSchema } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";

export const agentProfileSchemaVersion = 1;
const profileScopes = ["organization", "user"] as const;
export type AgentProfileScope = (typeof profileScopes)[number];

/** The workspace's agent.md convention (COP-06). Markdown is personality and working preferences. */
export interface AgentProfile {
  schemaVersion: typeof agentProfileSchemaVersion;
  workspace: string;
  scope: AgentProfileScope;
  /** The organization for an organization profile or the person for a personal profile. */
  owner: string;
  /** The configuration version, independent of the profile schema version. */
  version: number;
  markdown: string;
}

/** A profile edit. The server supplies the workspace and owner from the authenticated caller. */
export interface AgentProfileUpdate {
  scope: AgentProfileScope;
  expectedVersion: number;
  markdown: string;
}

const scope = { type: "string", enum: profileScopes };
const id = { type: "string", minLength: 1 };
const version = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const markdown = { type: "string", description: "The agent.md body. Personality and working preferences only." };

export const agentProfileSchema = {
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "workspace", "scope", "owner", "version", "markdown"],
  properties: { schemaVersion: { const: agentProfileSchemaVersion }, workspace: id, scope, owner: id, version, markdown },
} as const satisfies JsonSchema;

export const agentProfileUpdateSchema = {
  type: "object", additionalProperties: false,
  required: ["scope", "expectedVersion", "markdown"],
  properties: { scope, expectedVersion: version, markdown },
} as const satisfies JsonSchema;

/** The Markdown value. The configuration service owns its version, source and lock. */
export const agentProfileSetting = {
  key: "copilot.profile",
  version: 1,
  type: "string",
  label: "Agent profile",
  description: "Markdown describing the agent's personality and working preferences. Kept as configuration for the organization or the person.",
  scopes: [...profileScopes],
  effect: "jobBoundary",
} as const satisfies ConfigDefinition;
