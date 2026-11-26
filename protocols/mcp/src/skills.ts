import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { WorkspaceError, hintFor, type HintChannel } from "@open-workspace/core/errors";

/*
 * The way to work with the workspace, given to agents by the server itself and versioned with it (AGF-018, decision
 * 0035): the server's instructions (`skills/instructions.md`) and the skills (`skills/<name>/SKILL.md`, in the Agent
 * Skills format). They are read once at start, with `{{version}}` replaced by the server's version, and served:
 *
 *   - over MCP as the server's instructions, and as skills by the skills extension (SEP-2640): `skills/list`,
 *     `skills/get`, and each SKILL.md a resource at skill://open-workspace/<name>/SKILL.md;
 *   - as the capabilities `workspace.skills.list` and `workspace.skills.get`, for clients that read no skills (the tool
 *     answers with the same bytes as the resource) and for the command line (`open-workspace skills get core`).
 *
 * A skill names capabilities by their ids between backticks; each way in shows them as its own, tools over MCP and
 * commands on the command line, as hints do (core/errors.ts, hintFor).
 */

export interface Skill {
  name: string;
  description: string;
  /** The skill's frontmatter, as written, for the skills extension's listing. */
  frontmatter: Record<string, unknown>;
  /** SKILL.md with the version in place, capabilities named by their ids. */
  text: string;
}

const folder = new URL("../skills/", import.meta.url);
/** Where MCP clients read a skill. */
export const skillUri = (name: string) => `skill://open-workspace/${name}/SKILL.md`;

/** The frontmatter of a SKILL.md: plain `key: value` lines, and one level of nested keys, as the skills here write it. */
export function frontmatterOf(text: string): Record<string, unknown> {
  const found = /^---\n([\s\S]*?)\n---\n/.exec(text);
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

/** The instructions and every skill, as this server version serves them. */
export function loadSkills(version: string): { instructions: string; skills: Skill[] } {
  const read = (path: string) => readFileSync(new URL(path, folder), "utf8").replaceAll("{{version}}", version);
  const skills = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().map((name) => {
    const text = read(`${name}/SKILL.md`);
    const frontmatter = frontmatterOf(text);
    if (frontmatter.name !== name) throw new Error(`skills/${name}/SKILL.md names itself ${String(frontmatter.name)}: a skill's name is its folder's.`);
    return { name, description: String(frontmatter.description ?? ""), frontmatter, text };
  });
  return { instructions: read("instructions.md").trim(), skills };
}

/** A skill's text in the terms of one way in: tools over MCP, ids over HTTP, from which the command line makes commands. */
export const skillText = (text: string, channel: HintChannel) =>
  text.replace(/`capability:([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,})`/g, (_, id: string) => hintFor("`" + id + "`", channel, [id]));

/** A skill's entry for the skills extension: its URI, its frontmatter, and its one file with the digest of its bytes. */
export function skillEntry(skill: Skill) {
  const bytes = Buffer.from(skillText(skill.text, "mcp"), "utf8");
  const uri = skillUri(skill.name);
  return { uri, frontmatter: skill.frontmatter, resources: [{ uri, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.byteLength }] };
}

const channelOf = (channel: string): HintChannel => channel === "mcp" ? "mcp" : "http";

/** The skills as capabilities: the same bytes for clients that read no skills, and for the command line. */
export function skillCapabilities(skills: Skill[], version: string): Capability[] {
  const base = {
    version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true, openWorld: false, execution: "inline",
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] }, toolsets: ["core"],
    leftOut: { automation: "Not a step of flows: skills are guidance for agents and the people who write programs, and a flow's steps work on content." },
  } as const;
  const summary = { type: "object", required: ["name", "description", "version", "uri"], properties: {
    name: { type: "string" }, description: { type: "string" }, version: { type: "string", description: "The server version the skill is written for." },
    uri: { type: "string", description: "Where MCP clients read it as a resource." },
  } } as const;
  return [{
    definition: {
      ...base, id: "workspace.skills.list", acts: [{ act: "read", resource: "workspace.skill" }],
      description: "Lists the skills this server gives agents: how to work in the workspace (core), with sheets and with documents. Each has its name, what it is for and the server version it is written for; workspace.skills.get reads one.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: summary },
    },
    run: () => skills.map(({ name, description }) => ({ name, description, version, uri: skillUri(name) })),
  }, {
    definition: {
      ...base, id: "workspace.skills.get", acts: [{ act: "read", resource: "workspace.skill" }],
      description: "Reads one skill, written for this server's version: the way to work in the workspace (core), with sheets or with documents, as Markdown. Read core before the first change.",
      input: { type: "object", required: ["name"], examples: [{ name: "core" }], additionalProperties: false, properties: { format: { enum: ["http", "cli", "mcp"] }, name: { type: "string", description: "The skill's name, such as core.", examples: ["core"] } } },
      output: { type: "object", required: [...summary.required, "text"], properties: { ...summary.properties, text: { type: "string", description: "The skill, as Markdown with its frontmatter." } } },
    },
    run: (input, context) => {
      const skill = skills.find((each) => each.name === (input as { name: string }).name);
      if (!skill) {
        throw new WorkspaceError("not_found", `There is no skill ${(input as { name: string }).name}.`, {
          detail: { fields: ["name"], allowed: { name: skills.map((each) => each.name) } }, hintCapabilities: ["workspace.skills.list"], hint: "List the skills with `workspace.skills.list`.",
        });
      }
      return { name: skill.name, description: skill.description, version, uri: skillUri(skill.name), text: skillText(skill.text, (input as { format?: HintChannel }).format ?? channelOf(context.channel)) };
    },
  }];
}
