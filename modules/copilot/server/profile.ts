import type { ConfigContext } from "@open-workspace/server-core/config/service";

/** Resolve profile settings at places derived from the authenticated workspace and member. */
export function agentProfilePlace(workspace: string, member?: string): ConfigContext {
  // Configuration addresses a personal value by its user key. Keep each workspace's profile in its own place.
  return { organization: workspace, ...(member === undefined ? {} : { user: JSON.stringify([workspace, member]) }) };
}
import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import {
  fromAgentMd, INSTRUCTIONS_MAX, PROFILE_PROTOCOL, profileItems, profileStyles, toAgentMd,
  type AgentProfileDocument, type ProfileInEffect, type ProfileItem, type ProfileSource, type ProfileValues,
} from "@open-workspace/copilot-contracts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * The profile, agent.md, kept by the configuration service (COP-06, COP-07, SAT-03; docs/design/copilot.md, section 4).
 * Each item is a setting the organization and the person may set: the person's replaces the organization's unless the
 * organization locked it, and the configuration service says where each value in effect comes from. The organization's
 * policy is a setting of the organization alone. Nothing here is read by the tool gate: a profile grants nothing.
 */

const KEY: Record<ProfileItem, string> = {
  name: "copilot.profile.name", language: "copilot.profile.language", style: "copilot.profile.style", instructions: "copilot.profile",
};
export const POLICY = "copilot.policy";

const text = (key: string, label: string, description: string, maximum = 200): ServerConfigDefinition => ({
  key, version: 1, type: "string", label, description, scopes: ["organization", "user"], effect: "live",
  normalize: (value) => {
    const kept = String(value).trim();
    if (kept.length > maximum) throw new WorkspaceError("invalid_input", `${label} holds at most ${maximum} characters.`);
    return kept;
  },
});

/** The profile's settings, and the organization's policy. */
export const profileSettings: ServerConfigDefinition[] = [
  text(KEY.name, "Assistant's name", "What the assistant calls itself. The organization's is the default; a person may give theirs another unless the organization locks it.", 60),
  {
    ...text(KEY.language, "Answers in", "The language the assistant answers in, as a language tag such as en-US or zh-CN. Left empty, it answers in the language of the question.", 35),
    normalize: (value) => {
      const tag = String(value).trim();
      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)) throw new WorkspaceError("invalid_input", `${tag} is not a language tag such as en-US.`);
      return tag;
    },
  },
  {
    key: KEY.style, version: 1, type: "enum", options: [...profileStyles], default: "balanced", scopes: ["organization", "user"], effect: "live",
    label: "Style", description: "How the assistant writes: balanced, concise, detailed, friendly or formal.",
  },
  text(KEY.instructions, "Instructions", "The assistant's instructions in Markdown, the body of agent.md: who it is for, how it works and what it prefers. They grant no access and open no tool.", INSTRUCTIONS_MAX),
  {
    ...text(POLICY, "Organization policy for the assistant", "Instructions every assistant of the organization follows before anyone's own, which no person's agent.md changes: what to keep confidential, how to treat customers' data. They grant no access either.", INSTRUCTIONS_MAX),
    scopes: ["organization"],
  },
];

const sourceOf = (layer: ConfigLayer): ProfileSource =>
  layer === "user" ? "person" : layer === "organization" || layer === "installation" ? "organization" : layer === "default" ? "default" : "deployment";
const versionOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

export interface ProfileChange {
  scope: "person" | "organization";
  /** A whole agent.md: it replaces the profile at that scope. */
  markdown?: string;
  /** Items to change; `null` removes the scope's own value, so that it inherits again. */
  items?: Partial<Record<ProfileItem, string | null>>;
}

export interface ProfileChanged {
  profile: ProfileInEffect;
  /** Items the change did not take, each with why: locked above, or not allowed at that scope. */
  skipped: { item: ProfileItem; reason: string }[];
  /** What was wrong in an agent.md that was imported. */
  problems: string[];
}

export function createProfiles(configuration: ConfigurationService) {
  const places = (context: ExecutionContext) => agentProfilePlace(context.workspace, context.actor.id);

  async function stored(scope: "person" | "organization", context: ExecutionContext): Promise<AgentProfileDocument> {
    const at = places(context);
    const values: ProfileValues = {};
    const versions: number[] = [];
    for (const item of profileItems) {
      const own = await configuration.stored(KEY[item], scope === "person" ? "user" : "organization", at);
      versions.push(own.version);
      if (typeof own.value === "string" && own.value) values[item] = own.value;
    }
    return { protocol: PROFILE_PROTOCOL, scope, version: versions.join("."), owner: scope === "person" ? context.actor.id : context.workspace, ...values };
  }

  /** The profile in effect for the caller, item by item with where each comes from, and the policy above it. */
  async function inEffect(context: ExecutionContext): Promise<ProfileInEffect> {
    const reader = await configuration.snapshot(places(context));
    const items = {} as ProfileInEffect["items"];
    for (const item of profileItems) {
      const setting = await reader.resolve(KEY[item], places(context));
      const value = typeof setting.value === "string" && setting.value ? setting.value : undefined;
      items[item] = { ...(value === undefined ? {} : { value }), source: value === undefined ? "default" : sourceOf(setting.source), ...(setting.locked ? { locked: setting.locked.reason } : {}) };
    }
    const policySetting = await reader.resolve(POLICY, places(context));
    const policy = typeof policySetting.value === "string" && policySetting.value
      ? { text: policySetting.value, source: sourceOf(policySetting.source) === "organization" ? "organization" as const : "deployment" as const } : undefined;
    const [organization, person] = await Promise.all([stored("organization", context), stored("person", context)]);
    return { version: versionOf({ items, policy }), items, ...(policy ? { policy } : {}), organization, person };
  }

  /**
   * Changes the caller's own profile, or the organization's for its administrators. What the organization locked is
   * not taken and says why; the rest is kept together, each with the version it was read at (COP-07).
   */
  async function change(request: ProfileChange, context: ExecutionContext): Promise<ProfileChanged> {
    if (request.scope === "organization" && !administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", "Only the organization's administrators change its assistant's profile.");
    }
    if (request.markdown === undefined && !request.items) throw new WorkspaceError("invalid_input", "Give an agent.md or the items to change.");
    let wanted: Partial<Record<ProfileItem, string | null>> = { ...request.items };
    let problems: string[] = [];
    if (request.markdown !== undefined) {
      const read = fromAgentMd(request.markdown);
      problems = read.problems;
      // An agent.md is the whole profile: what it leaves out is no longer the scope's own.
      wanted = Object.fromEntries(profileItems.map((item) => [item, read.values[item] || null]));
    }
    const scope = request.scope === "person" ? "user" : "organization";
    const at = places(context);
    const skipped: ProfileChanged["skipped"] = [];
    const requests = [];
    for (const item of profileItems) {
      if (!(item in wanted)) continue;
      const value = wanted[item];
      const key = KEY[item];
      const own = await configuration.stored(key, scope, at);
      if (value === null && own.value === undefined) continue;
      if (value !== null && value === own.value) continue;
      const above = await configuration.preview(key, scope, at, { value: value ?? undefined, expectedVersion: own.version, actor: context.actor.id }).then(() => undefined, (error: unknown) => error);
      if (above) {
        skipped.push({ item, reason: above instanceof Error ? above.message : String(above) });
        continue;
      }
      requests.push({ key, value: value ?? undefined, expectedVersion: own.version, actor: context.actor.id });
    }
    if (requests.length) await configuration.changeMany(scope, at, requests, context);
    return { profile: await inEffect(context), skipped, problems };
  }

  return {
    inEffect, change,
    /** A scope's own profile as agent.md, for export. */
    async markdown(scope: "person" | "organization", context: ExecutionContext) { return toAgentMd(await stored(scope, context)); },
    keys: KEY,
  };
}

export type Profiles = ReturnType<typeof createProfiles>;
