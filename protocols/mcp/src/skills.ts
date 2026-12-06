import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { WorkspaceError, type HintChannel } from "@open-workspace/core/errors";
import { mayAdminister, skillText, type ServerSkill, type ServerSkills, type SkillReader } from "@open-workspace/server-core/server-skills";

/*
 * The way to work with the workspace, given to agents by the server itself and versioned with it (AGF-018, decision
 * 0035): the server's instructions (`skills/instructions.md`) and the skills. The skills are the registry's
 * (server-core/server-skills.ts): each part adds its own `skills/<name>/SKILL.md`, in the Agent Skills format, and
 * this adapter's three (core, documents, sheets, in `skills/`) are added the same way. They are served:
 *
 *   - over MCP as the server's instructions, and as skills by the skills extension (SEP-2640): `skills/list`,
 *     `skills/get`, and each SKILL.md a resource at skill://open-workspace/<name>/SKILL.md;
 *   - as the capabilities `workspace.skills.list` and `workspace.skills.get`, for clients that read no skills (the tool
 *     answers with the same bytes as the resource) and for the command line (`open-workspace skills get core`).
 *
 * Every way asks the registry with the caller: a skill for administrators is listed and read only by a caller who may
 * administer, and for anyone else it is a name nobody has (X9).
 *
 * A skill names capabilities by their ids between backticks; each way in shows them as its own, tools over MCP and
 * commands on the command line, as hints do (core/errors.ts, hintFor).
 */

const folder = new URL("../skills/", import.meta.url);
/** This adapter's own skills, which whoever makes the registry adds to it. */
export const mcpSkills = folder;
/** Where MCP clients read a skill. */
export const skillUri = (name: string) => `skill://open-workspace/${name}/SKILL.md`;

/** The server's instructions, as this server version gives them, capabilities named by their ids. */
export const loadInstructions = (version: string) => readFileSync(new URL("instructions.md", folder), "utf8").replaceAll("{{version}}", version).trim();

/** A skill's entry for the skills extension: its URI, its frontmatter, and its one file with the digest of its bytes. */
export function skillEntry(skill: ServerSkill) {
  const bytes = Buffer.from(skillText(skill.text, "mcp"), "utf8");
  const uri = skillUri(skill.name);
  return { uri, frontmatter: skill.frontmatter, resources: [{ uri, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.byteLength }] };
}

const channelOf = (channel: string): HintChannel => channel === "mcp" ? "mcp" : "http";

/** The skills as capabilities: the same bytes for clients that read no skills, and for the command line. */
export function skillCapabilities(
  skills: ServerSkills,
  version: string,
  hasAdminAccess?: (context: ExecutionContext) => Promise<boolean>,
): Capability[] {
  const base = {
    version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true, openWorld: false, execution: "inline",
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] }, toolsets: ["core"],
    leftOut: { automation: "Not a step of flows: skills are guidance for agents and the people who write programs, and a flow's steps work on content." },
  } as const;
  const summary = { type: "object", required: ["name", "description", "version", "uri", "audience"], properties: {
    name: { type: "string" }, description: { type: "string" }, version: { type: "string", description: "The server version the skill is written for." },
    uri: { type: "string", description: "Where MCP clients read it as a resource." },
    audience: { enum: ["everyone", "administrators"], description: "Who it is for. A skill for administrators is listed only for a caller who may administer." },
  } } as const;
  const summaryOf = ({ name, description, audience }: ServerSkill) => ({ name, description, version, uri: skillUri(name), audience });
  const reader = async (context: ExecutionContext): Promise<SkillReader> => {
    const baseReader: SkillReader = { scopes: context.scopes, ...(context.role ? { role: context.role } : {}), ...(context.delegation ? { delegation: context.delegation } : {}) };
    if (mayAdminister(baseReader) || !hasAdminAccess || (context.delegation && context.delegation.administer !== true)) return baseReader;
    const adminAccess = await hasAdminAccess(context).catch(() => false);
    return adminAccess ? { ...baseReader, adminAccess: true } : baseReader;
  };
  return [{
    definition: {
      ...base, id: "workspace.skills.list", acts: [{ act: "read", resource: "workspace.skill" }],
      description: "Lists the skills this server gives agents: how to work in the workspace (core), with sheets and with documents, and what each part added for its own work. A caller who may administer is also listed the skills for setting the workspace up and keeping it running. Each has its name, what it is for and the server version it is written for; workspace.skills.get reads one.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: summary },
    },
    run: async (_input, context) => skills.for(await reader(context)).map(summaryOf),
  }, {
    definition: {
      ...base, id: "workspace.skills.get", acts: [{ act: "read", resource: "workspace.skill" }],
      description: "Reads one skill, written for this server's version, as Markdown: the way to work in the workspace (core), with sheets or with documents, or a runbook for something an administrator sets up. Read core before the first change. A skill the caller is not listed is not found.",
      input: { type: "object", required: ["name"], examples: [{ name: "core" }], additionalProperties: false, properties: { format: { enum: ["http", "cli", "mcp"] }, name: { type: "string", description: "The skill's name, such as core.", examples: ["core"] } } },
      output: { type: "object", required: [...summary.required, "text"], properties: { ...summary.properties, text: { type: "string", description: "The skill, as Markdown with its frontmatter." } } },
    },
    run: async (input, context) => {
      const { name, format } = input as { name: string; format?: HintChannel };
      const resolvedReader = await reader(context);
      const skill = skills.find(name, resolvedReader);
      if (!skill) {
        // A skill that is not for the caller answers exactly as a name nobody has, and the names allowed are the caller's.
        throw new WorkspaceError("not_found", `There is no skill ${name}.`, {
          detail: { fields: ["name"], allowed: { name: skills.for(resolvedReader).map((each) => each.name) } }, hintCapabilities: ["workspace.skills.list"], hint: "List the skills with `workspace.skills.list`.",
        });
      }
      return { ...summaryOf(skill), text: skillText(skill.text, format ?? channelOf(context.channel)) };
    },
  }];
}
