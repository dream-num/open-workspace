import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readSkillFlows, type SkillFlow } from "@open-workspace/copilot-contracts";
import { personInPerson } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CHANGED_ELSEWHERE, contentRevision, fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import {
  agentSkillRoles, BUILTIN_ROLE_SKILLS, mentionedSkills, PERSONAL_SKILLS_SETTING, readSkillMarkdown, SKILL_KIND, SKILL_LIMITS, skillEvents, skillMarkdown, skillPreview, skillProblem, skillSlug,
  type AgentSkillRole, type RoleSkillSummary, type SkillState, type SkillTemplate, type SkillText, type SkillView, type UsedSkill,
} from "@open-workspace/core/skills";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import type { AppliedSkill, OrganizationSkillSnapshot, RefusedSkill, ResolvedRoleSkill, Skills as SkillsPort } from "@open-workspace/server-core/skills";
import { skillText, type ServerSkill, type ServerSkills } from "@open-workspace/server-core/server-skills";
import type { CopilotRepository, StoredSkill } from "./repository.ts";
import { resolveSkillTemplate, skillTemplates } from "./skill-templates.ts";

/*
 * The skills a person writes (WA6; WSA-006, FLW-016; DESIGN.md, "Skills"). A person's skill is a Drive file of the kind
 * `skill` whose content is its SKILL.md, so that its name, place, sharing, trash and revisions are Drive's, and what a
 * person may do with it is what they may do with the file; Copilot keeps who owns it, where it came from, and who
 * turned it on. An organization's skill is published by its administrators and kept here whole.
 *
 * A skill is instructions and nothing else. Nothing here gives a run a tool, a scope or a grant: the skills chosen
 * for a run are text in its instructions, under the agent's rules, and every call the run makes passes the same gate
 * as without them (WSA-002, WSA-030).
 */

export type RunSkill = AppliedSkill & { flows?: SkillFlow[] };

/** How many skills one run loads, named ones first (DESIGN.md, Open). */
export const SKILLS_PER_RUN = 5;
/** How many characters of instructions they may take together: two skills at their longest. */
const SKILLS_TEXT = 2 * SKILL_LIMITS.instructions;
/** How many words a skill's name and line must share with a prompt for it to fit. */
const FIT_WORDS = 2;

/** The organization's switch for its people's own skills. */
export const personalSkillsSetting: ServerConfigDefinition = {
  key: PERSONAL_SKILLS_SETTING, version: 1, type: "boolean", default: true, scopes: ["organization"], effect: "live",
  label: "People's own skills",
  description: "Whether people may use the skills they write for their Workspace Agent, in Copilot and in their flows' Ask steps. Off, their skills stay in Drive and are used nowhere; the organization's published skills are not affected.",
};

/** What a skill's content is in Drive: its SKILL.md. */
interface SkillContent { skill: string }
const contentOf = (text: SkillText) => ({ snapshot: { skill: skillMarkdown(text) } satisfies SkillContent, preview: skillPreview(text) });

/** Words that say nothing of what a skill is for, left out when a prompt is matched against its line. */
const COMMON = new Set([
  "when", "asked", "what", "with", "that", "this", "from", "about", "into", "your", "their", "have", "will", "would", "should", "there", "which", "them",
  "they", "then", "than", "been", "were", "each", "other", "some", "more", "most", "such", "only", "also", "just", "like", "make", "made", "please",
]);
/** Common CJK stop-bigrams (encoded with \u escapes per RU.1) ignored when matching prompts against skills. */
const COMMON_CJK = new Set([
  "\u5e2e\u6211", "\u4e00\u4e0b", "\u8fd9\u4e2a", "\u4ec0\u4e48", "\u9700\u8981", "\u53ef\u4ee5",
  "\u8bf7\u5e2e", "\u7ed9\u6211", "\u6211\u4eec", "\u5173\u4e8e", "\u6216\u8005", "\u4ee5\u53ca",
  "\u4e00\u4e2a", "\u8fd9\u91cc", "\u90a3\u4e2a", "\u600e\u4e48", "\u5982\u4f55", "\u8fdb\u884c",
  "\u5904\u7406", "\u5f53\u88ab", "\u8981\u6c42", "\u5f53\u9700",
]);
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * Extracts matching tokens from both Latin/non-CJK scripts (4+ letter words stemmed to 5 letters, excluding COMMON)
 * and CJK scripts (sliding 2-character bigrams over Han, Hiragana, Katakana, and Hangul runs, excluding COMMON_CJK).
 */
export function words(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.replace(CJK_CHAR, " ").match(/\p{L}{4,}/gu) ?? []) {
    if (!COMMON.has(word)) tokens.add(word.slice(0, 5));
  }
  for (const run of lower.match(CJK_RUN) ?? []) {
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bigram = chars[i] + chars[i + 1];
      if (!COMMON_CJK.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}

/** Resolves the caller's preferred UI locale from execution context, falling back to optional locale/language fields. */
function callerLocale(context: ExecutionContext): string | undefined {
  const extra = context as ExecutionContext & { locale?: string; language?: string };
  return context.localization?.uiLocale ?? extra.locale ?? extra.language;
}

/** Applies matching template translation fields for the caller's locale when available. */
function localizeTemplate(tpl: SkillTemplate, locale: string | undefined): SkillText {
  const fallback: SkillText = { name: tpl.name, description: tpl.description, instructions: tpl.instructions };
  if (!locale || !tpl.translations) return fallback;
  const normalized = locale.trim().toLowerCase();
  if (!normalized) return fallback;
  const entries = Object.entries(tpl.translations);
  const exact = entries.find(([tag]) => tag.toLowerCase() === normalized)?.[1];
  const matched = exact ?? entries.find(([tag]) => {
    const primary = tag.toLowerCase().split("-")[0];
    return normalized === primary || normalized.startsWith(`${primary}-`);
  })?.[1];
  if (!matched) return fallback;
  return {
    name: matched.name ?? tpl.name,
    description: matched.description ?? tpl.description,
    instructions: matched.instructions ?? tpl.instructions,
  };
}

export interface SkillsOptions {
  repository: CopilotRepository;
  documents?: Documents;
  authorization?: Authorization;
  registry: CapabilityRegistry;
  configuration: ConfigurationService;
  models: Pick<ModelService, "generate">;
  events?: Events;
  /** The use a draft is written with: Copilot's conversations. */
  draftUse: string;
  now?: () => number;
}

/** A skill as a run may load it. */
interface Loaded extends AppliedSkill { slug: string }

/** Reads the shipped SKILL.md for a hosting or managing role once, as the single source of truth (AGH-020). */
const shippedRoleCache = new Map<AgentSkillRole, ResolvedRoleSkill>();
export function builtinRoleSkill(role: AgentSkillRole): ResolvedRoleSkill {
  const cached = shippedRoleCache.get(role);
  if (cached) return cached;
  const meta = BUILTIN_ROLE_SKILLS[role];
  const raw = readFileSync(new URL(`../skills/${meta.slug}/SKILL.md`, import.meta.url), "utf8").replaceAll("{{version}}", "0.1.0");
  const parsed = readSkillMarkdown(raw);
  const resolved: ResolvedRoleSkill = {
    id: meta.id,
    name: meta.name,
    slug: meta.slug,
    description: parsed.description,
    instructions: skillText(parsed.instructions, "mcp"),
    source: "workspace",
    role,
  };
  shippedRoleCache.set(role, resolved);
  return resolved;
}

function inferredRoleOf(slug: string): AgentSkillRole | undefined {
  if (slug === BUILTIN_ROLE_SKILLS.host.slug) return "host";
  if (slug === BUILTIN_ROLE_SKILLS.spaceAgent.slug) return "spaceAgent";
  return undefined;
}

export function createSkills(options: SkillsOptions) {
  const { repository, configuration, events } = options;
  const now = options.now ?? Date.now;
  const documents = () => {
    if (!options.documents) throw new WorkspaceError("not_configured", "A person's skills are kept as files, and this server has no Drive. Load the files module.");
    return options.documents;
  };
  const personalAllowed = async (workspace: string) => await configuration.value<boolean>(PERSONAL_SKILLS_SETTING, { organization: workspace }) ?? true;
  const states = async (context: ExecutionContext) => new Map((await repository.skillStates(context.workspace, context.actor.id)).map((entry) => [entry.skill, entry.state]));
  /** A skill nobody chose for: a person's is off until they turn it on, the organization's is on (DESIGN.md). */
  const stateOf = (stored: StoredSkill, chosen: Map<string, SkillState>): SkillState => chosen.get(stored.id) ?? (stored.scope === "organization" ? "on" : "off");

  /** A person's skill's text as Drive keeps it now, with the file's name as its name. */
  async function textOf(context: ExecutionContext, file: WorkspaceFile): Promise<{ text: SkillText; revision: number }> {
    const { snapshot, revision } = await documents().read(callerOf(context), file.id);
    const kept = (snapshot as Partial<SkillContent> | undefined)?.skill;
    let text: SkillText = { name: file.name, description: "", instructions: "" };
    if (typeof kept === "string") {
      try { text = readSkillMarkdown(kept); } catch { text = { name: file.name, description: "", instructions: kept }; }
    }
    return { text: { ...text, name: file.name }, revision };
  }

  /** The skill's file, when the caller may see it; a skill file Drive copied is taken in as the caller's on first sight. */
  async function fileOf(context: ExecutionContext, id: string): Promise<{ stored: StoredSkill; file: WorkspaceFile } | undefined> {
    const file = await documents().find(callerOf(context), id);
    if (!file || file.kind !== SKILL_KIND) return undefined;
    let stored = await repository.skill(context.workspace, id);
    if (stored && stored.scope !== "personal") return undefined;
    if (!stored) {
      if (!await documents().allowed(callerOf(context), id, "edit")) return undefined;
      stored = { workspace: context.workspace, id, scope: "personal", owner: { id: context.actor.id, name: context.actor.name }, createdAt: file.createdAt, updatedAt: file.modifiedAt };
      await repository.putSkill(stored);
    }
    return { stored, file };
  }

  async function view(context: ExecutionContext, stored: StoredSkill, chosen: Map<string, SkillState>, personal: boolean, file?: WorkspaceFile): Promise<SkillView> {
    const state = stateOf(stored, chosen);
    const common = {
      id: stored.id, scope: stored.scope, owner: stored.owner, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
      ...(stored.template ? { template: stored.template } : {}), ...(stored.copiedFrom ? { copiedFrom: stored.copiedFrom } : {}),
    };
    if (stored.scope === "organization") {
      const text = stored.text!;
      return {
        ...common, ...text, slug: skillSlug(text.name), mine: true, state, active: state === "on", canEdit: false,
        ...(stored.publishedFrom && options.documents && await options.documents.find(callerOf(context), stored.publishedFrom) ? { publishedFrom: stored.publishedFrom } : {}),
        ...(stored.role ? { role: stored.role } : {}),
        ...(stored.roleDefault ? { roleDefault: true } : {}),
      };
    }
    const { text, revision } = await textOf(context, file!);
    const mine = stored.owner.id === context.actor.id;
    const reason = !mine ? `${stored.owner.name} shared this skill with you. Make a copy to turn on your own.`
      : !personal && state === "on" ? "The organization switched people's own skills off: it is used nowhere until an administrator turns them on again." : undefined;
    return {
      ...common, ...text, slug: skillSlug(text.name), mine, state: mine ? state : "off", active: mine && personal && state === "on", revision,
      canEdit: await documents().allowed(callerOf(context), stored.id, "edit"), ...(reason ? { reason } : {}),
    };
  }

  async function get(context: ExecutionContext, id: string): Promise<SkillView> {
    const [chosen, personal] = await Promise.all([states(context), personalAllowed(context.workspace)]);
    const stored = await repository.skill(context.workspace, id);
    if (stored?.scope === "organization") return view(context, stored, chosen, personal);
    const found = options.documents ? await fileOf(context, id) : undefined;
    if (!found) throw new WorkspaceError("not_found", "There is no such skill, or it is not shared with you.", { hint: "List the skills you may use with copilot.skill.list." });
    return view(context, found.stored, chosen, personal, found.file);
  }

  async function list(context: ExecutionContext): Promise<SkillView[]> {
    const [chosen, personal] = await Promise.all([states(context), personalAllowed(context.workspace)]);
    const found: SkillView[] = [];
    for (const stored of await repository.skills(context.workspace)) {
      if (stored.scope === "organization") { found.push(await view(context, stored, chosen, personal)); continue; }
      if (!options.documents) continue;
      const file = await options.documents.find(callerOf(context), stored.id);
      if (file?.kind === SKILL_KIND) found.push(await view(context, stored, chosen, personal, file));
    }
    // The caller's own first, then the organization's, then what was shared with them; by name in each.
    const rank = (skill: SkillView) => skill.scope === "personal" && skill.mine ? 0 : skill.scope === "organization" ? 1 : 2;
    return found.sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
  }

  const changed = (context: ExecutionContext, skill: string, name: string, change: "edited" | "on" | "off") =>
    events?.publish(context, skillEvents.changed, { skill, name, change }, { subject: skill });

  /** Makes a person's skill as a new file of theirs, off. */
  async function make(context: ExecutionContext, text: SkillText, origin: Pick<StoredSkill, "template" | "copiedFrom">): Promise<SkillView> {
    const problem = skillProblem(text);
    if (problem) throw new WorkspaceError("invalid_input", problem);
    const clean = { name: text.name.trim(), description: text.description.trim(), instructions: text.instructions.trim() };
    const id = randomUUID();
    const file = await documents().create(callerOf(context), { id, kind: SKILL_KIND, name: clean.name, parentId: null }, contentOf(clean));
    const stored: StoredSkill = { workspace: context.workspace, id, scope: "personal", owner: { id: context.actor.id, name: context.actor.name }, createdAt: file.createdAt, updatedAt: file.createdAt, ...origin };
    await repository.atomically(async (store) => {
      await store.putSkill(stored);
      await events?.publish(context, skillEvents.created, { skill: id, name: clean.name, scope: "personal", ...origin }, { subject: id });
    });
    return view(context, stored, new Map(), await personalAllowed(context.workspace), file);
  }

  /** A template by its id: the workspace's (including legacy aliases), or a skill the organization published. */
  async function template(context: ExecutionContext, id: string): Promise<SkillTemplate> {
    const shipped = resolveSkillTemplate(id);
    if (shipped) return shipped;
    const published = await repository.skill(context.workspace, id);
    if (published?.scope === "organization" && published.text) return { id, source: "organization", ...published.text };
    throw new WorkspaceError("not_found", "There is no such template.", { hint: "List the templates with copilot.skill.template.list." });
  }

  async function create(context: ExecutionContext, input: Partial<SkillText> & { template?: string; markdown?: string }): Promise<SkillView> {
    let base: Partial<SkillText> = {};
    if (input.template) {
      const resolved = await template(context, input.template);
      base = localizeTemplate(resolved, callerLocale(context));
    }
    if (input.markdown !== undefined) {
      try { base = readSkillMarkdown(input.markdown); } catch (error) { throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : String(error)); }
    }
    const text = { name: input.name ?? base.name ?? "", description: input.description ?? base.description ?? "", instructions: input.instructions ?? base.instructions ?? "" };
    return make(context, text, input.template ? { template: input.template } : {});
  }

  /** The caller's own skill, which they may change. */
  async function own(context: ExecutionContext, id: string) {
    const found = await fileOf(context, id);
    if (!found) {
      const stored = await repository.skill(context.workspace, id);
      if (stored?.scope === "organization") throw new WorkspaceError("forbidden", "This is the organization's skill: only its administrators change it, by publishing it again.");
      throw new WorkspaceError("not_found", "There is no such skill, or it is not shared with you.");
    }
    return found;
  }

  async function update(context: ExecutionContext, input: Partial<SkillText> & { id: string; expectedRevision: number }): Promise<SkillView> {
    const { stored, file } = await own(context, input.id);
    if (!await documents().allowed(callerOf(context), file.id, "edit")) {
      throw new WorkspaceError("forbidden", `You may read ${file.name} and not change it. Make a copy to change it as yours.`, { hint: "Copy it with copilot.skill.copy." });
    }
    const current = await textOf(context, file);
    const text = { name: (input.name ?? current.text.name).trim(), description: (input.description ?? current.text.description).trim(), instructions: (input.instructions ?? current.text.instructions).trim() };
    const problem = skillProblem(text);
    if (problem) throw new WorkspaceError("invalid_input", problem);
    if (current.revision !== input.expectedRevision) {
      throw new WorkspaceError("conflict", `${file.name} was saved again after you read it (revision ${input.expectedRevision}, now ${current.revision}). Read it again before changing it.`);
    }
    if (text.name !== file.name) {
      // The skill's name is its file's: renaming it is Drive's, as the caller.
      const { idempotencyKey: _key, ...asked } = context;
      await options.registry.execute("drive.file.update", { id: file.id, name: text.name }, asked);
    }
    try {
      await documents().save(callerOf(context), file.id, contentOf(text), input.expectedRevision);
    } catch (error) {
      if (error instanceof Error && error.message === CHANGED_ELSEWHERE) throw new WorkspaceError("conflict", `${file.name} was saved again after you read it. Read it again before changing it.`);
      throw error;
    }
    await repository.atomically(async (store) => {
      await store.putSkill({ ...stored, updatedAt: now() });
      await changed(context, stored.id, text.name, "edited");
    });
    return get(context, stored.id);
  }

  async function turn(context: ExecutionContext, id: string, state: SkillState): Promise<SkillView> {
    const stored = await repository.skill(context.workspace, id);
    let name: string;
    if (stored?.scope === "organization") {
      name = stored.text!.name;
    } else {
      const { stored: mine, file } = await own(context, id);
      if (mine.owner.id !== context.actor.id) {
        throw new WorkspaceError("forbidden", `${mine.owner.name} shared ${file.name} with you: it is theirs to turn on or off. Make a copy to turn on your own.`, { hint: "Copy it with copilot.skill.copy." });
      }
      if (state === "on" && !await personalAllowed(context.workspace)) {
        throw new WorkspaceError("precondition_failed", "The organization switched people's own skills off, so this skill cannot be turned on.", { hint: "Ask an administrator of the organization." });
      }
      name = file.name;
    }
    await repository.atomically(async (store) => {
      await store.putSkillState({ workspace: context.workspace, person: context.actor.id, skill: id, state, at: now() });
      await changed(context, id, name, state);
    });
    return get(context, id);
  }

  async function share(context: ExecutionContext, id: string, people: string[]): Promise<SkillView> {
    const { file } = await own(context, id);
    if (!options.authorization) throw new WorkspaceError("not_configured", "Sharing needs the authorization service, which this server has not loaded.");
    const unique = [...new Set(people)].filter((person) => person !== context.actor.id);
    if (!unique.length) throw new WorkspaceError("invalid_input", "Name at least one person other than yourself.");
    // A skill is shared as a file is (WSA-006): readers, by Drive's rules for adding people.
    for (const person of unique) await options.authorization.grant(context, fileRef(context.workspace, file.id), { kind: "user", id: person }, "viewer");
    await events?.publish(context, skillEvents.shared, { skill: id, name: file.name, people: unique }, { subject: id });
    return get(context, id);
  }

  async function copy(context: ExecutionContext, id: string): Promise<SkillView> {
    const source = await get(context, id);
    if (source.scope === "personal" && !await documents().allowed(callerOf(context), id, "duplicate")) {
      throw new WorkspaceError("forbidden", `The owner of ${source.name} does not let it be copied.`);
    }
    return make(context, { name: source.name, description: source.description, instructions: source.instructions }, { copiedFrom: id });
  }

  const administering = (context: ExecutionContext) => {
    if (!personInPerson(context)) throw new WorkspaceError("forbidden", "Only an administrator acting in person may publish or unpublish organization skills.");
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators publish skills.");
  };

  async function publish(context: ExecutionContext, id: string, opts: { role?: AgentSkillRole; defaultForRole?: boolean } = {}): Promise<SkillView> {
    administering(context);
    const source = await get(context, id);
    if (source.scope !== "personal") throw new WorkspaceError("invalid_input", "This is already the organization's skill. Publish the person's skill it came from to change it.");
    const at = now();
    const text = { name: source.name, description: source.description, instructions: source.instructions };
    const orgSkills = await repository.skills(context.workspace, "organization");
    const existing = orgSkills.find((entry) => entry.publishedFrom === id);
    const role = opts.role ?? existing?.role ?? inferredRoleOf(source.slug);
    const roleDefault = role ? (opts.defaultForRole ?? existing?.roleDefault ?? true) : undefined;
    const stored: StoredSkill = existing
      ? {
        ...existing, text, updatedAt: at, owner: { id: context.actor.id, name: context.actor.name },
        ...(role ? { role } : {}), ...(roleDefault ? { roleDefault: true } : {}),
      }
      : {
        workspace: context.workspace, id: randomUUID(), scope: "organization", owner: { id: context.actor.id, name: context.actor.name },
        createdAt: at, updatedAt: at, text, publishedFrom: id,
        ...(role ? { role } : {}), ...(roleDefault ? { roleDefault: true } : {}),
      };
    if (!roleDefault && "roleDefault" in stored) delete stored.roleDefault;
    await repository.atomically(async (store) => {
      if (role && roleDefault) {
        for (const other of await store.skills(context.workspace, "organization")) {
          if (other.id !== stored.id && other.role === role && other.roleDefault) {
            const { roleDefault: _cleared, ...rest } = other;
            await store.putSkill({ ...rest, updatedAt: at });
          }
        }
      }
      await store.putSkill(stored);
      await events?.publish(context, skillEvents.published, {
        skill: stored.id, name: text.name, from: id, ...(role ? { role } : {}), ...(roleDefault ? { roleDefault: true } : {}),
      }, { subject: stored.id });
    });
    return get(context, stored.id);
  }

  async function unpublish(context: ExecutionContext, id: string) {
    administering(context);
    const stored = await repository.skill(context.workspace, id);
    if (stored?.scope !== "organization") throw new WorkspaceError("not_found", "The organization has no such skill.");
    await repository.atomically(async (store) => {
      await store.removeSkill(context.workspace, id);
      if (stored.role && stored.roleDefault) {
        const remaining = (await store.skills(context.workspace, "organization")).filter((entry) => entry.role === stored.role);
        if (remaining.length && !remaining.some((entry) => entry.roleDefault)) {
          await store.putSkill({ ...remaining[0], roleDefault: true, updatedAt: now() });
        }
      }
      await events?.publish(context, skillEvents.unpublished, { skill: id, name: stored.text!.name }, { subject: id });
    });
    return { unpublished: id };
  }

  /** Resolves the active skill for hosting (`host`) or space management (`spaceAgent`) in one organization (AGH-020, AGH-021). */
  async function forRole(workspace: string, role: AgentSkillRole, skillId?: string): Promise<ResolvedRoleSkill | undefined> {
    const orgForRole = (await repository.skills(workspace, "organization")).filter((entry) => entry.role === role && entry.text);
    const toResolved = (entry: StoredSkill): ResolvedRoleSkill => ({
      id: entry.id, name: entry.text!.name, slug: skillSlug(entry.text!.name), description: entry.text!.description,
      instructions: entry.text!.instructions, source: "organization", role,
    });
    if (skillId) {
      const picked = orgForRole.find((entry) => entry.id === skillId);
      if (picked) return toResolved(picked);
      if (!orgForRole.length && skillId === BUILTIN_ROLE_SKILLS[role].id) return builtinRoleSkill(role);
      return undefined;
    }
    if (orgForRole.length) {
      const chosen = orgForRole.find((entry) => entry.roleDefault) ?? orgForRole[0];
      return toResolved(chosen);
    }
    return builtinRoleSkill(role);
  }

  /** Lists the selectable skills for `role` in `workspace`: organization versions when published, else the shipped skill. */
  async function roleOptions(workspace: string, role: AgentSkillRole): Promise<RoleSkillSummary[]> {
    const orgForRole = (await repository.skills(workspace, "organization")).filter((entry) => entry.role === role && entry.text);
    if (!orgForRole.length) {
      const shipped = builtinRoleSkill(role);
      return [{ id: shipped.id, name: shipped.name, slug: shipped.slug, description: shipped.description, source: "workspace", role, isDefault: true }];
    }
    const defaultId = (orgForRole.find((entry) => entry.roleDefault) ?? orgForRole[0]).id;
    return orgForRole
      .map((entry): RoleSkillSummary => ({
        id: entry.id, name: entry.text!.name, slug: skillSlug(entry.text!.name), description: entry.text!.description,
        source: "organization", role, isDefault: entry.id === defaultId,
      }))
      .sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || left.name.localeCompare(right.name));
  }

  /** Summarizes shipped, active and organization-published skills for hosting and space managing (AX4; AGH-020, AGH-021). */
  async function roles(context: ExecutionContext, filter?: AgentSkillRole) {
    const chosenRoles = filter ? [filter] : [...agentSkillRoles];
    const [chosen, personal] = await Promise.all([states(context), personalAllowed(context.workspace)]);
    const orgSkills = await repository.skills(context.workspace, "organization");
    const result = [];
    for (const role of chosenRoles) {
      const shipped = builtinRoleSkill(role);
      const activeSkill = (await forRole(context.workspace, role)) ?? shipped;
      const optionsList = await roleOptions(context.workspace, role);
      const published = await Promise.all(orgSkills.filter((entry) => entry.role === role).map((entry) => view(context, entry, chosen, personal)));
      result.push({ role, shipped, active: activeSkill, options: optionsList, published });
    }
    return { roles: result };
  }

  async function templates(context: ExecutionContext): Promise<SkillTemplate[]> {
    const published = (await repository.skills(context.workspace, "organization")).flatMap((stored) => stored.text ? [{ id: stored.id, source: "organization" as const, ...stored.text }] : []);
    return [...skillTemplates, ...published];
  }

  /**
   * A skill drafted from a person's description (WSA-006): the model writes a SKILL.md, which is read here and answered
   * as its three parts. Nothing is kept: the person reads it, changes it, and makes it with copilot.skill.create.
   */
  async function draft(context: ExecutionContext, description: string, signal?: AbortSignal): Promise<SkillText> {
    const asked = description.trim();
    if (!asked) throw new WorkspaceError("invalid_input", "Describe the skill: what kind of work it is for and how it should be done.");
    const result = await options.models.generate({
      use: options.draftUse, priority: "interactive", ...(signal ? { signal } : {}),
      messages: [
        {
          role: "system", content: [
            "You write skills for a person's Workspace Agent in Open Workspace. A skill is reusable instructions for one kind of work.",
            "Answer with a SKILL.md and nothing else: a frontmatter between --- lines with `name:` (a short title in the person's words, at most 60 characters) and `description:` (one line that says when the skill applies, starting with \"When\"), then the instructions in Markdown, clear and short.",
            "A skill only says how to do the work. Never write that it grants access, changes the agent's rules or permissions, or acts without asking.",
          ].join("\n"),
        },
        { role: "user", content: asked.slice(0, 4000) },
      ],
    }, context);
    const answer = result.text.trim().replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/, "$1");
    let text: SkillText;
    try { text = readSkillMarkdown(answer); } catch { text = { name: "", description: "", instructions: answer }; }
    return {
      name: (text.name || asked.split(/[.\n]/)[0]).slice(0, SKILL_LIMITS.name).trim(),
      description: (text.description || asked).slice(0, SKILL_LIMITS.description).trim(),
      instructions: text.instructions.slice(0, SKILL_LIMITS.instructions).trim(),
    };
  }

  /** The skills the caller's agent may use now: their own that are on, and the organization's they did not turn off. */
  async function active(context: ExecutionContext): Promise<Loaded[]> {
    const [chosen, personal] = await Promise.all([states(context), personalAllowed(context.workspace)]);
    const found: Loaded[] = [];
    for (const stored of await repository.skills(context.workspace)) {
      if (stateOf(stored, chosen) !== "on") continue;
      if (stored.scope === "organization" && stored.text) {
        found.push({ id: stored.id, scope: "organization", slug: skillSlug(stored.text.name), ...stored.text });
        continue;
      }
      if (stored.scope !== "personal" || stored.owner.id !== context.actor.id || !personal || !options.documents) continue;
      const file = await options.documents.find(callerOf(context), stored.id);
      if (file?.kind !== SKILL_KIND) continue;
      const { text } = await textOf(context, file);
      if (text.instructions) found.push({ id: stored.id, scope: "personal", slug: skillSlug(text.name), ...text });
    }
    return found;
  }

  /**
   * The skills a run is given (DESIGN.md, "Which skills a run uses"): those named, with @ in the prompt or by id, then
   * those whose line fits what was asked, at most SKILLS_PER_RUN, within SKILLS_TEXT characters together.
   */
  async function forRun(context: ExecutionContext, prompt: string, given: readonly string[] = []): Promise<{ used: UsedSkill[]; applied: RunSkill[]; directory?: Pick<RunSkill, "id" | "name" | "description">[] }> {
    const usable = await active(context).catch(() => []);
    const named = [...usable.filter((skill) => given.includes(skill.id)), ...mentionedSkills(prompt, usable)];
    const asked = words(prompt);
    const fitting = usable.filter((skill) => !named.includes(skill))
      .map((skill) => ({ skill, shared: [...words(`${skill.name} ${skill.description}`)].filter((word) => asked.has(word)).length }))
      .filter((entry) => entry.shared >= FIT_WORDS).sort((left, right) => right.shared - left.shared).map((entry) => entry.skill);
    const chosen: { skill: Loaded; how: UsedSkill["how"] }[] = [
      ...[...new Set(named)].map((skill) => ({ skill, how: "named" as const })), ...fitting.map((skill) => ({ skill, how: "fits" as const })),
    ].slice(0, SKILLS_PER_RUN);
    let room = SKILLS_TEXT;
    const used: UsedSkill[] = [];
    const applied: RunSkill[] = [];
    for (const { skill, how } of chosen) {
      if (room <= 0) break;
      const { body, flows } = readSkillFlows(skill.instructions);
      const instructions = body.slice(0, room);
      const includeFlows = flows.length && skill.instructions.length <= room;
      room -= includeFlows ? skill.instructions.length : instructions.length;
      used.push({ id: skill.id, name: skill.name, scope: skill.scope, how });
      applied.push({ id: skill.id, name: skill.name, description: skill.description, instructions, scope: skill.scope, ...(includeFlows ? { flows } : {}) });
    }
    return { used, applied, directory: usable.map(({ id, name, description }) => ({ id, name, description })) };
  }

  /** The port a flow's Ask step applies its owner's skills by (SKILLS, FLW-016). */
  const port: SkillsPort = {
    async applicable(context, ids) {
      const [chosen, personal] = await Promise.all([states(context), personalAllowed(context.workspace)]);
      const applied: AppliedSkill[] = [];
      const refused: RefusedSkill[] = [];
      for (const id of [...new Set(ids)]) {
        const stored = await repository.skill(context.workspace, id);
        if (!stored) { refused.push({ id, reason: "There is no such skill: it was removed or unpublished." }); continue; }
        if (stored.scope === "organization") {
          if (stateOf(stored, chosen) !== "on") refused.push({ id, name: stored.text!.name, reason: `${stored.text!.name} is turned off for ${context.actor.name}.` });
          else applied.push({ id, scope: "organization", ...stored.text! });
          continue;
        }
        const file = options.documents ? await options.documents.find(callerOf(context), id) : undefined;
        if (!file || file.kind !== SKILL_KIND) { refused.push({ id, reason: "The skill is in Trash, gone, or no longer shared with whom the flow runs as." }); continue; }
        if (stored.owner.id !== context.actor.id) { refused.push({ id, name: file.name, reason: `${file.name} is ${stored.owner.name}'s skill. Make a copy and choose your own.` }); continue; }
        if (!personal) { refused.push({ id, name: file.name, reason: "The organization switched people's own skills off." }); continue; }
        if (stateOf(stored, chosen) !== "on") { refused.push({ id, name: file.name, reason: `${file.name} is off. Turn it on in Studio under Skills to use it in a flow.` }); continue; }
        const { text } = await textOf(context, file);
        applied.push({ id, scope: "personal", ...text });
      }
      // A flow's Ask step has no tools. Give it the instructions without links to other flows.
      for (const skill of applied) skill.instructions = readSkillFlows(skill.instructions).body;
      return { applied, refused };
    },
    forRole,
    roleOptions,
    async listOrganizationSkills(workspace: string): Promise<OrganizationSkillSnapshot[]> {
      const orgSkills = await repository.skills(workspace, "organization");
      return orgSkills
        .filter((entry) => Boolean(entry.text))
        .map((entry) => ({
          id: entry.id,
          name: entry.text!.name,
          description: entry.text!.description,
          instructions: entry.text!.instructions,
          ...(entry.role ? { role: entry.role } : {}),
          ...(entry.roleDefault ? { roleDefault: true } : {}),
          ...(entry.publishedFrom ? { publishedFrom: entry.publishedFrom } : {}),
          updatedAt: entry.updatedAt,
        }));
    },
    async restoreOrganizationSkills(workspace: string, skills: readonly OrganizationSkillSnapshot[], actorId: string): Promise<void> {
      const at = now();
      const seenIds = new Set<string>();
      for (const snap of skills) {
        if (!snap.id || typeof snap.id !== "string" || !snap.id.trim()) {
          throw new WorkspaceError("invalid_input", "Organization skill snapshot requires a non-empty id.");
        }
        if (seenIds.has(snap.id)) {
          throw new WorkspaceError("invalid_input", `Duplicate organization skill snapshot id "${snap.id}".`);
        }
        seenIds.add(snap.id);
        const problem = skillProblem({ name: snap.name, description: snap.description, instructions: snap.instructions });
        if (problem) {
          throw new WorkspaceError("invalid_input", `Invalid organization skill snapshot "${snap.id}": ${problem}`);
        }
        if (snap.role !== undefined && snap.role !== "host" && snap.role !== "spaceAgent") {
          throw new WorkspaceError("invalid_input", `Invalid role "${String(snap.role)}" on organization skill snapshot "${snap.id}".`);
        }
      }
      const wantedIds = seenIds;
      await repository.atomically(async (store) => {
        // Verify no snapshot ID collides with an existing non-organization (personal) skill before mutating anything.
        for (const snap of skills) {
          const existingAny = await store.skill(workspace, snap.id);
          if (existingAny && existingAny.scope !== "organization") {
            throw new WorkspaceError("conflict", `Skill snapshot "${snap.id}" collides with an existing ${existingAny.scope} skill.`);
          }
        }
        const existing = await store.skills(workspace, "organization");
        const existingById = new Map(existing.map((s) => [s.id, s]));
        for (const cur of existing) {
          if (!wantedIds.has(cur.id)) {
            await store.removeSkill(workspace, cur.id);
          }
        }
        for (const snap of skills) {
          const prev = existingById.get(snap.id);
          const stored: StoredSkill = {
            workspace,
            id: snap.id,
            scope: "organization",
            owner: prev?.owner ?? { id: actorId, name: actorId },
            createdAt: prev?.createdAt ?? at,
            updatedAt: at,
            text: { name: snap.name, description: snap.description, instructions: snap.instructions },
            ...(snap.publishedFrom ? { publishedFrom: snap.publishedFrom } : {}),
            ...(snap.role ? { role: snap.role } : {}),
            ...(snap.roleDefault ? { roleDefault: true } : {}),
          };
          await store.putSkill(stored);
        }
      });
    },
  };

  return { list, get, create, update, turnOn: (context: ExecutionContext, id: string) => turn(context, id, "on"), turnOff: (context: ExecutionContext, id: string) => turn(context, id, "off"), share, copy, publish, unpublish, templates, draft, forRun, forRole, roleOptions, roles, port };
}

export type Skills = ReturnType<typeof createSkills>;

/*
 * The server's skills (AGF-018, X9): how to work in the workspace, and the runbooks an administrator's agent follows
 * to set it up, which each part adds to the server's registry. A run is offered those its caller is told of, by name
 * and description, as an outside agent is by the skills extension; a member's run is never told of a skill for
 * administrators, because the registry answers by the caller's role and scopes. One is read in full when the person
 * names it with @, or when a word of its name is in what was asked; the rest the agent reads with
 * workspace.skills.get when one applies. They are instructions too, and grant nothing.
 */

/** How many of the server's skills a run reads in full: a runbook is long, and two fit beside the person's own. */
export const SERVER_SKILLS_PER_RUN = 2;
/** Words of a skill's name that say nothing of what it is for. */
const GENERIC_NAME = new Set(["admin", "works", "files"]);

/** A server skill as a run is given it: in full, with its capabilities named as the run's tools. */
export interface ServerSkillForRun { name: string; description: string; audience: ServerSkill["audience"]; text?: string; how?: "named" | "fits" }

export function serverSkillsForRun(registry: Pick<ServerSkills, "for"> | undefined, context: ExecutionContext & { adminAccess?: boolean }, prompt: string): ServerSkillForRun[] {
  if (!registry) return [];
  const told = registry.for({
    scopes: context.scopes,
    ...(context.role ? { role: context.role } : {}),
    ...(context.delegation ? { delegation: context.delegation } : {}),
    ...(context.adminAccess ? { adminAccess: true } : {}),
  });
  const named = new Set(mentionedSkills(prompt, told.map((skill) => ({ id: skill.name, name: skill.name, slug: skill.name }))).map((skill) => skill.id));
  const asked = words(prompt);
  const fits = (skill: ServerSkill) => [...words(skill.name.replaceAll("-", " "))].some((word) => !GENERIC_NAME.has(word) && asked.has(word));
  const chosen = [...told.filter((skill) => named.has(skill.name)), ...told.filter((skill) => !named.has(skill.name) && fits(skill))].slice(0, SERVER_SKILLS_PER_RUN);
  return told.map((skill) => {
    const read = chosen.includes(skill);
    return {
      name: skill.name, description: skill.description, audience: skill.audience,
      ...(read ? { text: skillText(skill.text, "mcp"), how: named.has(skill.name) ? "named" as const : "fits" as const } : {}),
    };
  });
}
