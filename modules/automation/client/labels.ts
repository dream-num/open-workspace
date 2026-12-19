import { getLocale, translateText } from "@open-workspace/client-core/i18n";
import { FALLBACK_LANGUAGE } from "@open-workspace/core/localization";
import { ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { chatMessageCreated } from "@open-workspace/automation-contracts/chat";
import type { FlowFunction, FlowRunError } from "@open-workspace/automation-contracts";
import { AI_STEP_PREFIX, isAiStep } from "@open-workspace/automation-contracts/ai";

type Translate = (id: string) => string;

/** Keep the server's precise English diagnosis (including the variable or file name) when there is no translation. */
export function diagnostic(id: string, detail: string | undefined, t: Translate) {
  return detail && getLocale() === FALLBACK_LANGUAGE ? detail : t(id);
}

/** A run can be viewed in a different language from the one in which it failed. */
export function failureMessage(error: FlowRunError, t: Translate) {
  if (error.detail === "skill_off") return diagnostic("flows.skills.checkMissing", error.message, t);
  if (error.detail === "skills_unavailable") return diagnostic("flows.skills.unavailable", error.message, t);
  if (error.code === "forbidden") return diagnostic("flows.run.forbidden", error.message, t);
  return error.message;
}

/** A saved flow can refer to an event whose module is no longer installed. */
export function eventName(type: string, t: Translate, description?: string) {
  if (type === chatMessageCreated) return t("flows.chat.receives");
  if (type === ownMentionReceived) return t("flows.chat.ownMention");
  const key = `flows.event.${type}`;
  const label = t(key);
  if (label !== key) return label;
  if (description && description !== type) return description.split(". ")[0];
  return type.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " ");
}

// Some API descriptions refer to other capabilities by id. Keep those references in the details.
const technicalName = /\b[a-z][\w-]*(?:\.[a-z][\w-]*){2,}\b/i;

/** The registry ships plain text. Escape literal braces in examples such as mail merge fields for ICU. */
function registryText(id: string, english: string) {
  return translateText(id, english.replaceAll("'", "''").replace(/[{}]+/g, "'$&'"));
}

export function actionDescription(fn: FlowFunction) {
  return registryText(`flows.actionDescription.${fn.id}`, fn.description);
}

export function inputText(path: string | undefined, part: string, source: string) {
  // Unscoped schemas belong to the user's data node or external connector.
  if (!path) return source;
  const scoped = registryText(`flows.actionInput.${path}.${part}`, source);
  if (scoped !== source) return scoped;
  if (part === "label") return registryText(`flows.actionInput.label.${source}`, source);
  if (part.startsWith("option.")) return registryText(`flows.actionInput.${part}`, source);
  return scoped;
}

/** Give fallback keys word breaks in form labels. Preserve translated names and external schemas. */
export function inputLabel(path: string | undefined, key: string) {
  const name = inputText(path, "label", key);
  if (!path || name !== key) return name;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return words.replace(/\bids?\b/gi, word => word.length === 2 ? "ID" : "IDs").replace(/^[a-z]/, first => first.toUpperCase());
}

export type InputSchema = Record<string, unknown>;

/** A nullable choice still has distinct meanings for omitted, null and a concrete value. */
export function inputChoices(schema?: InputSchema): unknown[] | undefined {
  if (Array.isArray(schema?.enum)) return schema.enum;
  if (schema?.const !== undefined) return [schema.const];
  const variants = schema?.anyOf ?? schema?.oneOf;
  if (!Array.isArray(variants) || variants.length !== 2) return;
  const choices = variants.find(entry => Array.isArray(entry.enum));
  if (choices && variants.some(entry => entry.type === "null")) return [...choices.enum, null];
}

/** For the guide and summary only. A tag such as recipient.kind can be fixed in one branch and a list in another. */
export function displayProperties(schema?: InputSchema): Record<string, InputSchema> {
  const properties = (schema?.properties ?? {}) as Record<string, InputSchema>;
  const variants = schema?.anyOf ?? schema?.oneOf;
  if (!Array.isArray(variants)) return properties;
  const fields = { ...properties };
  for (const variant of variants) {
    for (const [name, field] of Object.entries(displayProperties(variant))) {
      const previous = inputChoices(fields[name]);
      const choices = inputChoices(field);
      if (previous && choices) {
        fields[name] = { ...field, enum: [...new Set([...previous, ...choices])] };
      } else if (!fields[name]) fields[name] = field;
    }
  }
  return fields;
}

export function inputOption(path: string | undefined, option: unknown, t: Translate) {
  if (option === null) return t("flows.panel.resetValue");
  if (path === "automation.ai.ask.fields.entry.type" || path === "automation.ai.extract.fields.entry.type") {
    if (option === "string" || option === "number" || option === "boolean" || option === "date") return t(`flows.type.${option}`);
  }
  return inputText(path, `option.${option}`, String(option));
}

export function actionHint(fn: FlowFunction, t: Translate, description = actionDescription(fn)) {
  if (isAiStep(fn.id)) return t(`flows.ai.${fn.id.slice(AI_STEP_PREFIX.length)}Line`);
  const key = `flows.actionHint.${fn.id}`;
  const line = t(key);
  if (line !== key) return line;
  const summary = description.split(/(?<=。)|(?<=\.) /, 1)[0];
  if (description === fn.id || technicalName.test(summary)) return t(`flows.add.effect.${fn.effect}`);
  return summary;
}

export function availabilityHint(fn: FlowFunction, t: Translate, hint: string) {
  const { state, reason } = fn.availability;
  if (state === "ready") return hint;
  if (getLocale() !== "zh-CN" && reason && reason !== fn.id && !technicalName.test(reason)) return reason;
  return t(`flows.add.${state}`);
}
