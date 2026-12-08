import { useEffect, useSyncExternalStore } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { SkillTemplate, SkillView } from "@open-workspace/core/skills";

/*
 * The person's skills as the page shows them in several places at once (WA6): the Skills tab, a skill opened from
 * Drive, and what @ offers in the composer. Read once, and again after each change, so that they agree.
 */

const LEGACY_TEMPLATE_ALIASES: Readonly<Record<string, string>> = {
  "quick-overview": "meeting-actions",
  "shorten-text": "shorten-polish",
};

/** Checks whether a skill's recorded `template` id corresponds to `templateId` (including legacy aliases). */
export function matchesTemplateId(skillTemplate: string | undefined, templateId: string): boolean {
  if (!skillTemplate) return false;
  return skillTemplate === templateId || LEGACY_TEMPLATE_ALIASES[skillTemplate] === templateId;
}

/** Resolves a skill template's display fields for the active UI locale (for example `zh-CN`), falling back to English. */
export function localizedSkillTemplate(template: SkillTemplate, locale: string | undefined): {
  name: string;
  description: string;
  outcomeSummary: string;
  examplePrompt: string;
  instructions: string;
} {
  const base = {
    name: template.name,
    description: template.description,
    outcomeSummary: template.outcomeSummary ?? template.description,
    examplePrompt: template.examplePrompt ?? `@${template.name}`,
    instructions: template.instructions,
  };
  if (!locale || !template.translations) return base;
  const normalized = locale.trim().toLowerCase();
  if (!normalized) return base;
  const entries = Object.entries(template.translations);
  const matched = entries.find(([tag]) => tag.toLowerCase() === normalized)?.[1]
    ?? entries.find(([tag]) => {
      const primary = tag.toLowerCase().split("-")[0];
      return normalized === primary || normalized.startsWith(`${primary}-`);
    })?.[1];
  if (!matched) return base;
  const name = matched.name ?? base.name;
  const description = matched.description ?? base.description;
  return {
    name,
    description,
    outcomeSummary: matched.outcomeSummary ?? description,
    examplePrompt: matched.examplePrompt ?? `@${name}`,
    instructions: matched.instructions ?? base.instructions,
  };
}

let skills: SkillView[] | undefined;
let error = "";
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
let snapshot = { skills, error };
const read = () => { if (snapshot.skills !== skills || snapshot.error !== error) snapshot = { skills, error }; return snapshot; };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
const set = (next: SkillView[] | undefined, failure = "") => { skills = next; error = failure; for (const listener of listeners) listener(); };

export function loadSkills(force = false) {
  if (loading && !force) return loading;
  loading = callCapability<SkillView[]>("copilot.skill.list").then((found) => set(found), (failure: unknown) => set(skills, failure instanceof Error ? failure.message : String(failure)));
  return loading;
}

const EMPTY_SKILLS: { skills: SkillView[]; error: string } = { skills: [], error: "" };

export function useSkills() {
  const modelsConfigured = useModelsConfigured();
  const current = useSyncExternalStore(subscribe, read);
  useEffect(() => { if (modelsConfigured) void loadSkills(); }, [modelsConfigured]);
  return modelsConfigured ? current : EMPTY_SKILLS;
}

/** Calls a capability that answers a skill, and reads the list again. */
export async function changeSkill(id: string, input: object): Promise<SkillView> {
  const answer = await callCapability<SkillView>(id, input);
  await loadSkills(true);
  return answer;
}
