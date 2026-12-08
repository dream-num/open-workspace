import type { JsonSchema } from "./capability.ts";

/*
 * Skills a person writes (WSA-006, FLW-016; package WA6). A skill is reusable instructions for one kind of work: a name,
 * a line that says when it applies, and the instructions as text, in the form the workspace's own skills have
 * (AGF-018): a SKILL.md in the Agent Skills format, its frontmatter naming it and describing it, its body the
 * instructions. A person's skill is a Drive file of the kind `skill`, so that its name, place, sharing and saved
 * revisions are Drive's; an organization's is published by its administrators and kept by Copilot.
 *
 * A skill is instructions and nothing else. It never widens what the agent may do (WSA-002): every call the agent makes
 * while following one is decided by its rules and its person's access as without it, and what the agent reads while
 * following one stays data (WSA-030).
 *
 * Copilot serves the capabilities named here (`skillCapabilities`) and publishes the events (`skillEvents`); a flow's Ask
 * step applies the skills its owner chose through server-core's port (`SKILLS`). This file is what both sides and the
 * page share: the shape of a skill, its SKILL.md form, and how a prompt names one with @.
 */

/** The kind of Drive file a person's skill is kept as. */
export const SKILL_KIND = "skill";

/**
 * How long each part may be. The description is the Agent Skills format's own limit (1,024 characters); a name is a
 * file's name; the instructions are what one skill may add to a model's instructions.
 */
export const SKILL_LIMITS = { name: 100, description: 1024, instructions: 20_000 } as const;

/** A skill's three parts, as a person writes them. */
export interface SkillText {
  /** What it is called, and what @ completes: "Weekly status in three bullets". */
  name: string;
  /** The line that says when it applies: what the agent matches against what was asked. */
  description: string;
  /** What to do, as text, Markdown allowed. */
  instructions: string;
}

/** Whose a skill is: one person's, a file of theirs; or the organization's, published for everyone. */
export const skillScopes = ["personal", "organization"] as const;
export type SkillScope = (typeof skillScopes)[number];

/** The appointed-agent roles with shipped skills and organization-published versions (AX4; AGH-020, AGH-021). */
export const agentSkillRoles = ["host", "spaceAgent"] as const;
export type AgentSkillRole = (typeof agentSkillRoles)[number];

/** The built-in shipped skill for each appointed-agent role (AGH-020). */
export const BUILTIN_ROLE_SKILLS: Record<AgentSkillRole, { id: string; slug: string; name: string }> = {
  host: { id: "builtin:host-a-meeting", slug: "host-a-meeting", name: "Host a meeting" },
  spaceAgent: { id: "builtin:manage-a-space", slug: "manage-a-space", name: "Manage a space" },
};

/** Maximum length of extra per-meeting or per-space instructions added by a host or manager (AGH-021). */
export const ROLE_INSTRUCTIONS_LIMIT = 4000;

/** Summary of an active or selectable skill for hosting a meeting or managing a space (AGH-020, AGH-021). */
export interface RoleSkillSummary {
  id: string;
  name: string;
  slug: string;
  description: string;
  source: "workspace" | "organization";
  role: AgentSkillRole;
  isDefault: boolean;
}

/** A skill reference recorded on an appointment or activity item (AGH-020). */
export interface ActivitySkillRef {
  id: string;
  name: string;
  source: "workspace" | "organization";
}

/** On or off for the person who reads it. A skill is off until its person turns it on (WSA-006). */
export const skillStates = ["on", "off"] as const;
export type SkillState = (typeof skillStates)[number];

/** A skill as the caller sees it. */
export interface SkillView extends SkillText {
  id: string;
  scope: SkillScope;
  /** The name as the Agent Skills format writes it in SKILL.md: lower case, digits and hyphens. */
  slug: string;
  /** A person's skill: its owner. An organization's: the administrator who published it. */
  owner: { id: string; name: string };
  /** Whether it is the caller's own: only their own personal skills, and the organization's, can be on for them. */
  mine: boolean;
  /** On or off for the caller. A skill shared with them is always off: they take a copy and turn their own on. */
  state: SkillState;
  /** Whether the agent uses it now: on, and not switched off by the organization. */
  active: boolean;
  /** Why it is not used now although it is on, or why the caller cannot turn it on. */
  reason?: string;
  /** For a personal skill, the Drive revision its text was read at, to save against. */
  revision?: number;
  canEdit: boolean;
  /** The template it was made from, or the skill it was copied from. */
  template?: string;
  copiedFrom?: string;
  /** For an organization's skill: the skill it was published from, when the caller may see that. */
  publishedFrom?: string;
  /** When set, this skill is for hosting meetings (`host`) or managing Chat spaces (`spaceAgent`) (AGH-021). */
  role?: AgentSkillRole;
  /** For an organization skill with a role: true when it is the organization's default replacing the shipped skill. */
  roleDefault?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Categories grouping skill templates for browsing during onboarding and in Copilot Skills. */
export const skillTemplateCategories = [
  "general",
  "finance-legal",
  "sales-customer",
  "hr-operations",
  "engineering-product",
  "marketing-data",
] as const;
export type SkillTemplateCategory = (typeof skillTemplateCategories)[number];

/** Localized strings for one skill template in a language tag (such as `"zh-CN"`). */
export interface SkillTemplateTranslation {
  name?: string;
  description?: string;
  outcomeSummary?: string;
  examplePrompt?: string;
  instructions?: string;
}

/** A skill to start from, offered by the workspace or published by the organization (WSA-006). */
export interface SkillTemplate extends SkillText {
  id: string;
  source: "workspace" | "organization";
  category?: SkillTemplateCategory;
  featured?: boolean;
  outcomeSummary?: string;
  examplePrompt?: string;
  translations?: Record<string, SkillTemplateTranslation>;
}

/** A skill a run or a step used, as it names it. */
export interface UsedSkill {
  id: string;
  name: string;
  scope: SkillScope;
  /** `named` when the person named it with @ (or a flow's step chose it), `fits` when its line fitted what was asked. */
  how: "named" | "fits";
}

/** The capabilities Copilot serves for skills. */
export const skillCapabilities = {
  list: "copilot.skill.list",
  get: "copilot.skill.get",
  create: "copilot.skill.create",
  update: "copilot.skill.update",
  draft: "copilot.skill.draft",
  turnOn: "copilot.skill.turnon",
  turnOff: "copilot.skill.turnoff",
  share: "copilot.skill.share",
  copy: "copilot.skill.copy",
  templates: "copilot.skill.template.list",
  publish: "copilot.skill.publish",
  unpublish: "copilot.skill.unpublish",
  roles: "copilot.skill.roles",
} as const;

/** The events of skills. Their data names skills and people, never a skill's text. */
export const skillEvents = {
  created: "copilot.skill.created",
  changed: "copilot.skill.changed",
  shared: "copilot.skill.shared",
  published: "copilot.skill.published",
  unpublished: "copilot.skill.unpublished",
} as const;

/** The setting by which an organization switches its people's own skills off (WSA-006). */
export const PERSONAL_SKILLS_SETTING = "copilot.personalSkills";

/** The setting mapping published organization skill ids to target department ids recommended to new members (`skillId -> departmentIds[]`). */
export const skillWelcomeDepartmentSetting = "organization.welcomeSkillDepartments";
export type WelcomeSkillDepartmentMap = Record<string, string[]>;

/** A name as the Agent Skills format writes it: lower case letters, digits and single hyphens, at most 64 characters. */
export function skillSlug(name: string): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "") || "skill";
}

const quoted = (text: string) => JSON.stringify(text.replace(/\s+/g, " ").trim());

/** A skill as a SKILL.md: the form the workspace's own skills are served in (protocols/mcp/skills). */
export function skillMarkdown(skill: SkillText): string {
  return [
    "---", `name: ${skillSlug(skill.name)}`, `description: ${quoted(skill.description)}`, "metadata:", `  title: ${quoted(skill.name)}`, "---", "",
    skill.instructions.trim(), "",
  ].join("\n");
}

/** Why a skill's parts cannot be kept, or nothing when they can. */
export function skillProblem(skill: Partial<SkillText>): string | undefined {
  if (!skill.name?.trim()) return "A skill needs a name.";
  if (skill.name.trim().length > SKILL_LIMITS.name) return `A skill's name is at most ${SKILL_LIMITS.name} characters.`;
  if (!skill.description?.trim()) return "A skill needs a line that says when it applies.";
  if (skill.description.length > SKILL_LIMITS.description) return `A skill's line is at most ${SKILL_LIMITS.description} characters.`;
  if (!skill.instructions?.trim()) return "A skill needs its instructions.";
  if (skill.instructions.length > SKILL_LIMITS.instructions) return `A skill's instructions are at most ${SKILL_LIMITS.instructions} characters.`;
  return undefined;
}

/**
 * Reads a SKILL.md: its frontmatter between --- lines, with `name`, `description` and the title under `metadata`, then
 * the instructions. A file that is not one is refused with why. The name is the title where there is one, since the
 * slug is only how the format writes it.
 */
export function readSkillMarkdown(text: string): SkillText {
  const found = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, "").trimStart());
  if (!found) throw new Error("A SKILL.md starts with its frontmatter between --- lines.");
  const values: Record<string, string> = {};
  const lines = found[1].split(/\r?\n/);
  let section = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const pair = /^(\s*)([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const [, indent, key, rest] = pair;
    if (!indent) section = rest.trim() ? "" : key;
    const raw = rest.trim();
    if (!raw) continue;
    const fullKey = indent && section ? `${section}.${key}` : key;
    if (/^[>|][+-]?$/.test(raw)) {
      const folded = raw.startsWith(">");
      const block: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1];
        if (!next.trim()) { block.push(""); index += 1; continue; }
        const nextIndent = /^(\s*)/.exec(next)?.[1].length ?? 0;
        if (nextIndent <= indent.length) break;
        block.push(next.trim());
        index += 1;
      }
      values[fullKey] = folded ? block.filter(Boolean).join(" ") : block.join("\n").trim();
      continue;
    }
    let value = raw;
    if (/^".*"$/.test(raw)) { try { value = JSON.parse(raw) as string; } catch { value = raw.slice(1, -1); } }
    else if (/^'.*'$/.test(raw)) value = raw.slice(1, -1).replaceAll("''", "'");
    values[fullKey] = value;
  }
  return { name: (values["metadata.title"] ?? values.name ?? "").trim(), description: (values.description ?? "").trim(), instructions: found[2].trim() };
}

/** What a skill's text says in the few lines a file list shows. */
export const skillPreview = (skill: SkillText) => `${skill.name}: ${skill.description}`.slice(0, 500);

/**
 * The skills a prompt names with @: `@` and a skill's name, or its slug, case and spacing aside, at the start of the
 * prompt or after a space, and not followed by a letter or a digit. Longer names are matched first, so that
 * "@Weekly status in three bullets" is not taken for a skill called "Weekly status".
 */
export function mentionedSkills<Skill extends { id: string; name: string; slug?: string }>(prompt: string, skills: readonly Skill[]): Skill[] {
  const fold = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, " ");
  const text = fold(prompt);
  const names = skills.flatMap((skill) => [skill.name, skill.slug ?? skillSlug(skill.name)].map((name) => ({ skill, name: fold(name.trim()) })))
    .filter((entry) => entry.name).sort((left, right) => right.name.length - left.name.length);
  const found: Skill[] = [];
  const taken: [number, number][] = [];
  for (const { skill, name } of names) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(`@${name}`, from);
      if (at < 0) break;
      from = at + 1;
      const end = at + name.length + 1;
      const before = at === 0 || /\s|[(\[{"'“]/.test(text[at - 1]);
      const after = end >= text.length || !/[\p{L}\p{N}_]/u.test(text[end]);
      if (!before || !after || taken.some(([start, stop]) => at < stop && end > start)) continue;
      taken.push([at, end]);
      if (!found.includes(skill)) found.push(skill);
    }
  }
  return found;
}

/** A skill as programs read it. */
export const skillViewSchema: JsonSchema = {
  type: "object", required: ["id", "scope", "name", "slug", "description", "instructions", "owner", "mine", "state", "active", "canEdit", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string", description: "For a person's skill, its Drive file's id." },
    scope: { type: "string", enum: [...skillScopes], description: "personal: a person's own, a Drive file; organization: published by the organization's administrators for everyone." },
    name: { type: "string", description: "Its name, which @ completes in Copilot." },
    slug: { type: "string", description: "The name as SKILL.md writes it." },
    description: { type: "string", description: "The line that says when it applies." },
    instructions: { type: "string", description: "What to do, as text." },
    owner: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } }, description: "Whose it is, or who published it." },
    mine: { type: "boolean", description: "Whether the caller can turn it on: their own skill, or the organization's." },
    state: { type: "string", enum: [...skillStates], description: "On or off for the caller; off until they turn it on." },
    active: { type: "boolean", description: "Whether the agent uses it now." },
    reason: { type: "string", description: "Why it is not used although it is on, or why the caller cannot turn it on." },
    revision: { type: "number", description: "The Drive revision its text was read at, to save against." },
    canEdit: { type: "boolean" },
    template: { type: "string", description: "The template it was made from." },
    copiedFrom: { type: "string", description: "The skill it was copied from." },
    publishedFrom: { type: "string", description: "For an organization's skill, the skill it was published from." },
    role: { type: "string", enum: [...agentSkillRoles], description: "When set, this skill is for hosting meetings (host) or managing Chat spaces (spaceAgent)." },
    roleDefault: { type: "boolean", description: "For an organization skill with a role: true when it is the organization's default version taking the place of the shipped skill." },
    createdAt: { type: "number" }, updatedAt: { type: "number" },
  },
};

export const activitySkillRefSchema: JsonSchema = {
  type: "object", required: ["id", "name", "source"], additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1, maxLength: 100 },
    name: { type: "string", minLength: 1, maxLength: SKILL_LIMITS.name },
    source: { type: "string", enum: ["workspace", "organization"] },
  },
};

export const roleSkillSummarySchema: JsonSchema = {
  type: "object", required: ["id", "name", "slug", "description", "source", "role", "isDefault"], additionalProperties: false,
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    slug: { type: "string" },
    description: { type: "string" },
    source: { type: "string", enum: ["workspace", "organization"] },
    role: { type: "string", enum: [...agentSkillRoles] },
    isDefault: { type: "boolean" },
  },
};

/** A skill a run or a step used. */
export const usedSkillSchema: JsonSchema = {
  type: "object", required: ["id", "name", "scope", "how"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, scope: { type: "string", enum: [...skillScopes] },
    how: { type: "string", enum: ["named", "fits"], description: "named: named with @ or chosen in a step; fits: its line fitted what was asked." },
  },
};
