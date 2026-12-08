import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { agentSkillRoles, roleSkillSummarySchema, SKILL_LIMITS, skillCapabilities as ids, skillEvents, skillTemplateCategories, skillViewSchema, type AgentSkillRole, type SkillText } from "@open-workspace/core/skills";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { assertModelConfigured, requireConfiguredModelAvailability, type ModelService } from "@open-workspace/server-core/models";
import type { Skills } from "./skills.ts";

/*
 * The skills a person writes, as capabilities (WA6; WSA-006, AGF-018): what the Skills tab does, a program can do,
 * over HTTP, MCP and the command line by the same implementation. Turning a skill on and sharing it are a person's
 * own acts and are left out of MCP, as agent.md's changes and Drive's sharing are; publishing is administration.
 * None of them is a step of flows: a flow's Ask step applies skills, it does not manage them.
 */

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const own = { automation: "Not a step of flows: a person's skills are made, changed and turned on by them or an assistant they use, and a flow's Ask step applies the ones its owner chose." } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: own, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: ["http", "mcp", "cli"], leftOut: own, requires: { scopes: ["write"] } } as const;
const personsOwn = {
  ...own,
  mcp: "A person's own act: a skill shapes every later run of their agent, so an outside assistant drafts and writes skills and the person turns them on, as agent.md is kept from MCP (DESIGN.md, Open).",
} as const;
const sharing = {
  ...own,
  mcp: "Not offered to agents, as Drive's sharing is not: an assistant led astray by what it read must not share a person's skill.",
} as const;

const id = { type: "string", minLength: 1, maxLength: 100, description: "The skill's id, as copilot.skill.list answers it." };
const text = {
  name: { type: "string", minLength: 1, maxLength: SKILL_LIMITS.name, description: "Its name, which @ completes in Copilot; it is the Drive file's name." },
  description: { type: "string", minLength: 1, maxLength: SKILL_LIMITS.description, description: "The line that says when it applies, such as \"When asked to summarize a weekly status update\"." },
  instructions: { type: "string", minLength: 1, maxLength: SKILL_LIMITS.instructions, description: "What to do, as text; Markdown allowed." },
} as const;
const templateTranslation: JsonSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    outcomeSummary: { type: "string" },
    examplePrompt: { type: "string" },
    instructions: { type: "string" },
  },
};
const template: JsonSchema = {
  type: "object", required: ["id", "source", "name", "description", "instructions"],
  properties: {
    id: { type: "string" },
    source: { type: "string", enum: ["workspace", "organization"], description: "workspace: offered by Open Workspace; organization: published by its administrators." },
    category: { type: "string", enum: [...skillTemplateCategories], description: "Category grouping the template for browsing." },
    featured: { type: "boolean", description: "Whether this template is highlighted as one of the core onboarding defaults." },
    outcomeSummary: { type: "string", description: "One-line summary of the concrete output this skill produces." },
    examplePrompt: { type: "string", description: "Example prompt demonstrating how to invoke the skill with @." },
    translations: { type: "object", additionalProperties: templateTranslation, description: "Localized template text keyed by BCP 47 language tag (for example zh-CN)." },
    ...text,
  },
};
const drafted: JsonSchema = { type: "object", required: ["name", "description", "instructions"], properties: text };

/** The skill's events. Their data names the skill, never its text. */
export const skillEventDefinitions: EventDefinition[] = [
  {
    type: skillEvents.created, version: 1, description: "A person made a skill: written, from a template, from a draft or as a copy. It is off until they turn it on.",
    data: {
      type: "object", required: ["skill", "name", "scope"],
      properties: {
        skill: { type: "string", description: "The skill's id, its Drive file's." }, name: { type: "string" }, scope: { type: "string", enum: ["personal"] },
        template: { type: "string", description: "The template it was made from." }, copiedFrom: { type: "string", description: "The skill it was copied from." },
      },
    },
  },
  {
    type: skillEvents.changed, version: 1, description: "A skill was edited by its person, or turned on or off by someone for themselves. Read it with copilot.skill.get.",
    data: { type: "object", required: ["skill", "name", "change"], properties: { skill: { type: "string" }, name: { type: "string" }, change: { type: "string", enum: ["edited", "on", "off"] } } },
  },
  {
    type: skillEvents.shared, version: 1, description: "A person shared one of their skills with others, who may read it and take a copy of their own.",
    data: { type: "object", required: ["skill", "name", "people"], properties: { skill: { type: "string" }, name: { type: "string" }, people: { type: "array", items: { type: "string" }, description: "The people it was shared with, by id." } } },
  },
  {
    type: skillEvents.published, version: 1, description: "An administrator published a skill for everyone in the organization, or published it again with new text.",
    data: {
      type: "object", required: ["skill", "name", "from"],
      properties: {
        skill: { type: "string", description: "The organization's skill." }, name: { type: "string" },
        from: { type: "string", description: "The person's skill it was published from." },
        role: { type: "string", enum: [...agentSkillRoles], description: "When set, the appointed-agent role (host or spaceAgent) this skill applies to." },
        roleDefault: { type: "boolean", description: "True when this skill is the organization's default version for its role." },
      },
    },
  },
  {
    type: skillEvents.unpublished, version: 1, description: "An administrator took one of the organization's skills away: it is no longer offered or used.",
    data: { type: "object", required: ["skill", "name"], properties: { skill: { type: "string" }, name: { type: "string" } } },
  },
];

export function skillCapabilityList(skills: Skills, models: Pick<ModelService, "available" | "configured">, draftUse: string): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], extra: Partial<Capability<Input>> = {}): Capability => ({
    definition,
    ...extra,
    availability: async (context) => {
      const configured = await requireConfiguredModelAvailability(models, context);
      if (configured.state !== "ready") return configured;
      return extra.availability ? extra.availability(context) : { state: "ready" };
    },
    run: async (input: Input, context, signal) => {
      await assertModelConfigured(models, context);
      return run(input, context, signal);
    },
  }) as Capability;
  return [
    define({
      ...query, id: ids.list, acts: [{ act: "read", resource: "copilot.skill" }],
      description: "Lists the skills the caller may use or read: their own (Drive files of the kind skill), the organization's published ones, and those others shared with them. Each with its name, the line that says when it applies, its instructions, whether it is on for the caller and used now, and why not. A skill is off until its person turns it on; one shared with the caller is theirs to copy, never to turn on.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: skillViewSchema },
    }, (_input, call) => skills.list(call)),

    define<{ id: string }>({
      ...query, id: ids.get, acts: [{ act: "read", resource: "copilot.skill" }],
      description: "Reads one skill the caller may see: its name, line and instructions, whose it is, whether it is on for the caller and used now, and the Drive revision its text was read at, which copilot.skill.update saves against.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: skillViewSchema,
    }, ({ id: skill }, call) => skills.get(call, skill)),

    define<Partial<SkillText> & { template?: string; markdown?: string }>({
      ...command, id: ids.create, acts: [{ act: "create", resource: "copilot.skill" }], idempotent: false,
      description: "Makes a skill of the caller's, a Drive file of the kind skill in their My Drive: written as a name, a line that says when it applies and instructions; from a template of copilot.skill.template.list, its parts replacing the template's; or from a whole SKILL.md. It is off until its person turns it on. Answers with the skill.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          ...text, template: { type: "string", maxLength: 100, description: "A template's id to start from." },
          markdown: { type: "string", maxLength: SKILL_LIMITS.instructions + SKILL_LIMITS.description + 1000, description: "A whole SKILL.md in the Agent Skills format: frontmatter with name and description, then the instructions." },
        },
      },
      output: skillViewSchema,
    }, (input, call) => skills.create(call, input)),

    define<Partial<SkillText> & { id: string; expectedRevision: number }>({
      ...command, id: ids.update, acts: [{ act: "edit", resource: "copilot.skill" }], idempotent: true,
      description: "Changes a skill the caller may edit: its name (which renames its file), its line or its instructions; only what is given changes. Saved against the revision copilot.skill.get answered, refused when it was saved since. Whether it is on stays as it was. Answers with the skill.",
      input: {
        type: "object", required: ["id", "expectedRevision"], additionalProperties: false,
        properties: { id, ...text, expectedRevision: { type: "number", description: "The revision copilot.skill.get answered." } },
      },
      output: skillViewSchema,
    }, (input, call) => skills.update(call, input)),

    define<{ description: string }>({
      ...query, id: ids.draft, openWorld: true,
      acts: [{ act: "read", resource: "copilot.skill", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Drafts a skill from the caller's description of it, with the model the organization chose for Copilot's conversations: a name, a line that says when it applies, and instructions, for the person to read and change. Nothing is kept: make it with copilot.skill.create.",
      input: { type: "object", required: ["description"], additionalProperties: false, properties: { description: { type: "string", minLength: 1, maxLength: 4000, description: "What the skill is for and how the work should be done, in the person's words." } } },
      output: drafted,
    }, ({ description }, call, signal) => skills.draft(call, description, signal), { availability: (context) => models.available(draftUse, context) }),

    define<{ id: string }>({
      ...command, id: ids.turnOn, idempotent: true, channels: ["http", "cli"], leftOut: personsOwn,
      acts: [{ act: "enable", resource: "copilot.skill" }],
      description: "Turns one of the caller's skills on, or one of the organization's back on for them: their agent then uses it when they name it with @ in Copilot and when its line fits what they ask, and their flows' Ask steps may choose it. A skill shared with the caller cannot be turned on; copy it. Refused while the organization switched people's own skills off. Answers with the skill.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: skillViewSchema,
    }, ({ id: skill }, call) => skills.turnOn(call, skill)),

    define<{ id: string }>({
      ...command, id: ids.turnOff, acts: [{ act: "disable", resource: "copilot.skill" }], idempotent: true,
      description: "Turns one of the caller's skills off, or one of the organization's off for them alone: their agent no longer uses it, @ no longer offers it, and a flow's Ask step that chose it fails its checks. Answers with the skill.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: skillViewSchema,
    }, ({ id: skill }, call) => skills.turnOff(call, skill)),

    define<{ id: string; people: string[] }>({
      ...command, id: ids.share, idempotent: true, channels: ["http", "cli"], leftOut: sharing,
      acts: [{ act: "share", resource: "copilot.skill", reaches: ["people"] }],
      description: "Shares one of the caller's skills with people of the organization, as Drive shares a file: they may read it and take a copy of their own, which is off until they turn it on. Drive's rules for adding people apply. Answers with the skill.",
      input: { type: "object", required: ["id", "people"], additionalProperties: false, properties: { id, people: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1 }, description: "The people, by their user ids." } } },
      output: skillViewSchema,
    }, ({ id: skill, people }, call) => skills.share(call, skill, people)),

    define<{ id: string }>({
      ...command, id: ids.copy, acts: [{ act: "copy", resource: "copilot.skill" }], idempotent: false,
      description: "Takes a copy of a skill the caller may read, shared with them or the organization's, as a skill of their own in their My Drive, off until they turn it on. Answers with the copy.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: skillViewSchema,
    }, ({ id: skill }, call) => skills.copy(call, skill)),

    define({
      ...query, id: ids.templates, acts: [{ act: "read", resource: "copilot.skill" }],
      description: "Lists the skills to start from: the workspace's enterprise templates (such as Project summary, Meeting notes & actions, Draft external reply, and Shorten & polish) and those the organization's administrators published, each with its name, line, instructions, category, outcome summary, example prompt, and translations. Make one with copilot.skill.create and its template.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: template },
    }, (_input, call) => skills.templates(call)),

    define<{ id: string; role?: AgentSkillRole; defaultForRole?: boolean }>({
      ...command, id: ids.publish, idempotent: true, administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
      acts: [{ act: "publish", resource: "copilot.skill", reaches: ["people"] }],
      description: "Publishes a skill an administrator may read for everyone in the organization: its text at this moment becomes the organization's skill, offered to every member and on for them until they turn it off; publishing the same skill again replaces the text. Pass role ('host' or 'spaceAgent') to publish an organization version of Host a meeting or Manage a space that takes the place of the shipped skill for members. A skill is instructions only and never widens permissions. Answers with the organization's skill.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: { ...id, description: "The person's skill to publish." },
          role: { type: "string", enum: [...agentSkillRoles], description: "Optional role ('host' for hosting meetings or 'spaceAgent' for managing Chat spaces)." },
          defaultForRole: { type: "boolean", description: "When role is set, whether this published skill is the organization's default version replacing the shipped skill (defaults to true)." },
        },
      },
      output: skillViewSchema,
    }, ({ id: skill, role, defaultForRole }, call) => skills.publish(call, skill, { ...(role ? { role } : {}), ...(defaultForRole !== undefined ? { defaultForRole } : {}) })),

    define<{ id: string }>({
      ...command, id: ids.unpublish, idempotent: true, effect: "destructive", administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
      acts: [{ act: "unpublish", resource: "copilot.skill", reaches: ["people"] }],
      description: "Takes one of the organization's published skills away, for its administrators: nobody is offered it or uses it any more, and flows that chose it fail their checks. The person's skill it was published from stays theirs. Answers its id.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { ...id, description: "The organization's skill." } } },
      output: { type: "object", required: ["unpublished"], properties: { unpublished: { type: "string" } } },
    }, ({ id: skill }, call) => skills.unpublish(call, skill)),

    define<{ role?: AgentSkillRole }>({
      ...base, kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
      id: ids.roles, acts: [{ act: "read", resource: "copilot.skill" }],
      description: "Lists the active, shipped and organization-published skills for hosting meetings ('host') and managing Chat spaces ('spaceAgent') in the caller's organization (AGH-020, AGH-021). When the organization publishes its own versions for a role, its default replaces the shipped skill for members.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          role: { type: "string", enum: [...agentSkillRoles], description: "Optional role filter: 'host' or 'spaceAgent'; omit for both." },
        },
      },
      output: {
        type: "object", required: ["roles"],
        properties: {
          roles: {
            type: "array",
            items: {
              type: "object", required: ["role", "shipped", "active", "options", "published"],
              properties: {
                role: { type: "string", enum: [...agentSkillRoles] },
                shipped: { type: "object", required: ["id", "name", "slug", "description", "instructions", "source", "role"], properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" }, description: { type: "string" }, instructions: { type: "string" }, source: { enum: ["workspace", "organization"] }, role: { enum: [...agentSkillRoles] } } },
                active: { type: "object", required: ["id", "name", "slug", "description", "instructions", "source", "role"], properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" }, description: { type: "string" }, instructions: { type: "string" }, source: { enum: ["workspace", "organization"] }, role: { enum: [...agentSkillRoles] } } },
                options: { type: "array", items: roleSkillSummarySchema },
                published: { type: "array", items: skillViewSchema },
              },
            },
          },
        },
      },
    }, ({ role }, call) => skills.roles(call, role)),
  ];
}
