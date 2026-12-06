import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { toolName } from "@open-workspace/core/capability";
import type { HintChannel } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { token } from "./module.ts";

/*
 * The skills the server gives agents (AGF-018, X9): how to work in the workspace, and how to set up and keep running
 * what an administrator configures. Each part writes the skills for what it owns, as `skills/<name>/SKILL.md` beside
 * its code in the Agent Skills format, and adds its folder here when it starts; the server entry binds the registry
 * and adds the folders of what is not a module. Nothing lists the skills in one place: protocols/mcp serves whatever
 * is here over MCP and as the capabilities `workspace.skills.list` and `workspace.skills.get`, and Copilot offers
 * them to its person's agent.
 *
 * A skill says who it is for in its frontmatter (`metadata.audience`): `everyone`, or `administrators`. A skill for
 * administrators is listed and read only by a caller who may administer: an owner or admin of the organization, the
 * deployment's administrators, an app whose grant says `administer`, a service account given administration where
 * the organization opened it. Anyone else is not told it exists: reading it answers as a name nobody has.
 *
 * A skill is text and nothing else. It opens nothing and holds no credential: every capability it names is checked
 * for the caller like any other call. It names capabilities as `capability:<id>` and settings as `setting:<key>`
 * between backticks, which `pnpm check` holds against the catalog and the declared settings (scripts/skills.mjs), and
 * each way in shows a capability as its own: a tool over MCP, a command on the command line (`skillText`).
 */

/** Who a skill is for. */
export const skillAudiences = ["everyone", "administrators"] as const;
export type SkillAudience = (typeof skillAudiences)[number];

export interface ServerSkill {
  /** Its folder's name, and what `workspace.skills.get` reads it by: lower case letters, digits and hyphens. */
  name: string;
  /** What it is for and when to read it: what an agent chooses it by. */
  description: string;
  audience: SkillAudience;
  /** The part that added it: a module's id, a connector's, or the platform's own. */
  part: string;
  /** The skill's frontmatter, as written, for the skills extension's listing. */
  frontmatter: Record<string, unknown>;
  /** SKILL.md with the version in place, capabilities and settings named by their ids. */
  text: string;
}

/** What says whether a caller may be told of a skill: a context has it, and so has a principal with its organization. */
export type SkillReader = Pick<ExecutionContext, "role" | "scopes" | "delegation"> & {
  /** True when the caller holds BP57 org-wide administrative standing (`adminPrivileges.myStanding`). */
  adminAccess?: boolean;
};

/**
 * Whether the caller may administer: by their role in the organization, BP57 org-wide admin privileges,
 * or the scope a deployment's administrator has. An app acting for someone may only when its grant gives it
 * `administer`: its person's role alone is not the app's.
 */
export const mayAdminister = (reader: SkillReader) => (!reader.delegation || reader.delegation.administer === true)
  && (administers(reader.role) || reader.scopes.includes("admin") || reader.adminAccess === true);

/** The frontmatter of a SKILL.md: plain `key: value` lines, and one level of nested keys, as the skills here write it. */
export function frontmatterOf(text: string): Record<string, unknown> {
  const found = /^---\n([\s\S]*?)\n---\n/.exec(text.replaceAll("\r\n", "\n"));
  if (!found) throw new Error("A SKILL.md starts with its frontmatter between --- lines.");
  const values: Record<string, unknown> = {};
  let nested: Record<string, unknown> | undefined;
  const value = (raw: string) => /^".*"$/.test(raw.trim()) ? JSON.parse(raw.trim()) as string : raw.trim();
  for (const line of found[1].split("\n")) {
    const pair = /^(\s*)([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const [, indent, key, rest] = pair;
    if (indent && nested) nested[key] = value(rest);
    else if (!rest.trim()) values[key] = nested = {};
    else {
      values[key] = value(rest);
      nested = undefined;
    }
  }
  return values;
}

/** A name as the Agent Skills format has it: lower case letters, digits and single hyphens, at most 64 characters. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The Agent Skills format's limit for a description. */
export const SKILL_DESCRIPTION_LIMIT = 1024;

/** The capabilities a skill names, by id, in the order it names them, each once. */
export const capabilitiesNamed = (text: string) => [...new Set([...text.matchAll(/`capability:([a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)`/g)].map((match) => match[1]))];
/** The settings a skill names, by key. */
export const settingsNamed = (text: string) => [...new Set([...text.matchAll(/`setting:([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+)`/g)].map((match) => match[1]))];

/**
 * A skill's text in the terms of one way in, as hints are (core/errors.ts, hintFor): a capability is a tool over MCP
 * and a command on the command line, and stays its id over HTTP. A setting stays its key.
 */
export const skillText = (text: string, channel: HintChannel) => text
  .replace(/`capability:([a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)`/g, (_, id: string) => `\`${channel === "mcp" ? toolName(id) : channel === "cli" ? `open-workspace ${id.split(".").join(" ")}` : id}\``)
  .replace(/`setting:([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+)`/g, "`$1`");

/**
 * One SKILL.md as the server serves it, or the reasons it cannot: a skill whose frontmatter does not say what it is
 * called, what it is for, which version it is written for and who it is for stops the server at start.
 */
export function readSkill(part: string, name: string, raw: string, version: string): ServerSkill {
  const text = raw.replaceAll("{{version}}", version);
  const where = `${part}: skills/${name}/SKILL.md`;
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = frontmatterOf(text);
  } catch (error) {
    throw new Error(`${where}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const problems: string[] = [];
  if (!SKILL_NAME.test(name) || name.length > 64) problems.push("a skill's name is lower case letters, digits and single hyphens, at most 64 characters");
  if (frontmatter.name !== name) problems.push(`it names itself ${String(frontmatter.name)}: a skill's name is its folder's`);
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) problems.push("it needs a description: what it is for and when to read it");
  if (description.length > SKILL_DESCRIPTION_LIMIT) problems.push(`its description is at most ${SKILL_DESCRIPTION_LIMIT} characters`);
  const metadata = (frontmatter.metadata ?? {}) as Record<string, unknown>;
  if (!raw.includes('version: "{{version}}"') || metadata.version !== version) problems.push('metadata.version is "{{version}}": a skill is written for the server version it comes with');
  const audience = metadata.audience as SkillAudience;
  if (!skillAudiences.includes(audience)) problems.push(`metadata.audience says who it is for: ${skillAudiences.join(" or ")}`);
  if (problems.length) throw new Error(`${where}: ${problems.join("; ")}.`);
  return { name, description, audience, part, frontmatter, text };
}

export interface ServerSkills {
  /** Adds a part's skills: every `<name>/SKILL.md` in its folder. Two skills of one name stop the server. */
  add(part: string, folder: URL): void;
  /** Every skill, by name, whoever it is for: for the checks, never for an answer to a caller. */
  all(): readonly ServerSkill[];
  /** The skills a caller is told of, by name: those for everyone, and those for administrators when they may administer. */
  for(reader: SkillReader): ServerSkill[];
  /** One skill the caller is told of, or nothing: a skill that is not for them is not there. */
  find(name: string, reader: SkillReader): ServerSkill | undefined;
}

/** The registry of one server, whose skills carry its version. */
export function serverSkills(version: string): ServerSkills {
  const skills = new Map<string, ServerSkill>();
  const sorted = () => [...skills.values()].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const told = (skill: ServerSkill, reader: SkillReader) => skill.audience === "everyone" || mayAdminister(reader);
  return {
    add(part, folder) {
      const base = folder.href.endsWith("/") ? folder : new URL(`${folder.href}/`);
      if (!existsSync(base)) throw new Error(`${part} adds skills from ${base.pathname}, which is not there.`);
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = new URL(`${entry.name}/SKILL.md`, base);
        if (!existsSync(file)) throw new Error(`${part}: skills/${entry.name} has no SKILL.md.`);
        const skill = readSkill(part, entry.name, readFileSync(file, "utf8"), version);
        const other = skills.get(skill.name);
        if (other) throw new Error(`${part}: the skill ${skill.name} is ${other.part}'s already: a skill's name is one part's.`);
        skills.set(skill.name, skill);
      }
    },
    all: sorted,
    for: (reader) => sorted().filter((skill) => told(skill, reader)),
    find(name, reader) {
      const skill = skills.get(name);
      return skill && told(skill, reader) ? skill : undefined;
    },
  };
}

/** The platform's own skills, for what no module owns: the cluster, backup and restore. The server entry adds them. */
export const platformSkills = new URL("../skills/", import.meta.url);

export const SERVER_SKILLS = token<ServerSkills>("workspace.skills", "the skills the server gives agents, to which each part adds its own");
