import { getLocale, translateText } from "@open-workspace/client-core/i18n";
import { ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { chatMessageCreated } from "@open-workspace/automation-contracts/chat";
import type { FlowFunction } from "@open-workspace/automation-contracts";
import { AI_STEP_PREFIX, isAiStep } from "@open-workspace/automation-contracts/ai";

type Translate = (id: string) => string;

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
