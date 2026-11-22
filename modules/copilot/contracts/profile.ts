/*
 * The profile of a person's assistant, `agent.md` (COP-06, COP-07; docs/design/copilot.md, section 4): a Markdown body
 * of instructions a person reads and edits, with a few items beside it, kept by the configuration service at two
 * scopes. The organization's is the default and may lock any item; the person's replaces what the organization leaves
 * open. Above both stands the organization's policy, instructions every assistant of the organization follows and no
 * person changes. A profile grants nothing: it opens no tool, reaches no data and overrides no rule.
 *
 * The name `agent.md` is this project's convention, not AG-UI's, and not the repository's AGENTS.md.
 */

export const PROFILE_PROTOCOL = 1;

/** How the assistant writes. */
export const profileStyles = ["balanced", "concise", "detailed", "friendly", "formal"] as const;
export type ProfileStyle = (typeof profileStyles)[number];

/** The items of a profile, each a setting of its own: what a person may change is decided item by item. */
export const profileItems = ["name", "language", "style", "instructions"] as const;
export type ProfileItem = (typeof profileItems)[number];
export type ProfileValues = Partial<Record<ProfileItem, string>>;

/** The most a profile's instructions may hold, in characters. */
export const INSTRUCTIONS_MAX = 8000;

/** A profile at one scope, as it is exported and imported. */
export interface AgentProfileDocument extends ProfileValues {
  protocol: typeof PROFILE_PROTOCOL;
  scope: "organization" | "person";
  /** Changes whenever one of its values does. */
  version: string;
  /** The organization's id, or the person's. */
  owner: string;
}

/** Where the value in effect of an item comes from. */
export type ProfileSource = "default" | "deployment" | "organization" | "person";

export interface ProfileItemInEffect {
  value?: string;
  source: ProfileSource;
  /** Why the person may not change it, when the organization locked it. */
  locked?: string;
}

/** The profile in effect for a person, with where each part comes from (SAT-03). */
export interface ProfileInEffect {
  /** The version of everything below together: a run records the one it used. */
  version: string;
  items: Record<ProfileItem, ProfileItemInEffect>;
  /** The organization's own instructions, which come first and which no person's profile changes. */
  policy?: { text: string; source: "deployment" | "organization" };
  organization: AgentProfileDocument;
  person: AgentProfileDocument;
}

/** A profile as `agent.md`: its items in front matter, its instructions below. */
export function toAgentMd(profile: AgentProfileDocument): string {
  const lines = ["---", `protocol: ${profile.protocol}`, `scope: ${profile.scope}`, `version: ${profile.version}`, `owner: ${profile.owner}`];
  for (const item of ["name", "language", "style"] as const) {
    const value = profile[item];
    if (value !== undefined) lines.push(`${item}: ${value.replace(/[\r\n]+/g, " ")}`);
  }
  lines.push("---", "");
  const instructions = (profile.instructions ?? "").replace(/\s+$/, "");
  return `${lines.join("\n")}\n${instructions}${instructions ? "\n" : ""}`;
}

/**
 * What an `agent.md` says, item by item, and what is wrong with it. Front matter is optional; a key it does not know is
 * reported, never guessed at. `version`, `owner` and `scope` are read and left: a profile is imported where it is put.
 */
export function fromAgentMd(text: string): { values: ProfileValues; problems: string[] } {
  const problems: string[] = [];
  const values: ProfileValues = {};
  let body = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body);
  if (front) {
    body = body.slice(front[0].length);
    for (const line of front[1].split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const pair = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
      if (!pair) { problems.push(`This line of the front matter is not "key: value": ${line.trim()}`); continue; }
      const [, key, raw] = pair;
      const value = raw.replace(/^(["'])(.*)\1$/, "$2").trim();
      if (key === "protocol") {
        if (value !== String(PROFILE_PROTOCOL)) problems.push(`This agent.md is of protocol ${value}; this workspace reads protocol ${PROFILE_PROTOCOL}.`);
      } else if (key === "name" || key === "language") {
        if (value) values[key] = value;
      } else if (key === "style") {
        if ((profileStyles as readonly string[]).includes(value)) values.style = value;
        else problems.push(`style is one of ${profileStyles.join(", ")}, not "${value}".`);
      } else if (!["version", "owner", "scope"].includes(key)) problems.push(`agent.md has no item ${key}.`);
    }
  }
  const instructions = body.replace(/^\n+/, "").replace(/\s+$/, "");
  if (instructions.length > INSTRUCTIONS_MAX) problems.push(`The instructions hold ${instructions.length} characters; at most ${INSTRUCTIONS_MAX} are kept.`);
  values.instructions = instructions.slice(0, INSTRUCTIONS_MAX);
  return { values, problems };
}
