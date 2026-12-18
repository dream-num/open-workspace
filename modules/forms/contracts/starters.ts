import type { FormTemplateDefinition } from "./types.ts";
import { chineseStarters } from "./starters.zh-CN.ts";

// Translate only the built-in seed. Branch targets, quiz keys and names supplied by the author stay intact.
export function localizeStarter(source: FormTemplateDefinition, locale?: string): FormTemplateDefinition {
  const form = structuredClone(source);
  const words = locale === "zh-CN" ? chineseStarters[form.id] : undefined;
  if (!words) return form;
  form.name = form.zhName;
  form.description = form.zhDescription;
  form.postSubmit.confirmationMessage = words.confirmation ?? form.postSubmit.confirmationMessage;
  for (const section of form.sections) {
    section.title = words[section.id] ?? section.title;
    if (section.description) section.description = words[`${section.id}.description`] ?? section.description;
  }
  for (const q of form.questions) {
    q.title = words[q.id] ?? q.title;
    if (q.scaleMinLabel) q.scaleMinLabel = words[`${q.id}.min`] ?? q.scaleMinLabel;
    if (q.scaleMaxLabel) q.scaleMaxLabel = words[`${q.id}.max`] ?? q.scaleMaxLabel;
    if (q.quiz?.correctFeedback) q.quiz.correctFeedback = words[`${q.id}.correct`] ?? q.quiz.correctFeedback;
    if (q.quiz?.incorrectFeedback) q.quiz.incorrectFeedback = words[`${q.id}.incorrect`] ?? q.quiz.incorrectFeedback;
    for (const items of [q.options, q.gridRows, q.gridColumns, q.lineItemColumns]) {
      for (const item of items ?? []) item.label = words[`${q.id}.${item.id}`] ?? item.label;
    }
  }
  return form;
}
