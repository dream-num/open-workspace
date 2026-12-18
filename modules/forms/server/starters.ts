import { defaultPostSubmit, type FormTemplateDefinition } from "@open-workspace/forms-contracts";
import { chineseDefaults, chineseStarters } from "./starters.zh-CN.ts";

const englishDefaults = {
  title: "Untitled form",
  section: "Section 1",
  question: "Untitled question",
  numberedQuestion: (number: number) => `Question ${number}`,
  name: "Name",
  options: ["Option 1", "Option 2"],
  confirmation: defaultPostSubmit().confirmationMessage,
  responses: (title: string) => `${title} (Responses)`,
  noQuestions: "The model returned no usable new questions. Try a more specific prompt.",
  choiceRequired: "Choose an existing multiple-choice, checkbox or dropdown question.",
  modelUnavailable: "No AI models service is available in this workspace.",
  writtenResponseRequired: "A summary needs at least one written response.",
  missingSummary: "The model did not return a response summary. Try again.",
  invalidImage: "Invalid form image.",
  invalidFormat: "Invalid form text formatting or link.",
  invalidFiles: "Expected Drive file IDs and names.",
  invalidStyle: "Invalid form text style.",
  titleRequired: "A form title is required.",
  fieldAccess: "Choose a smart table you can edit.",
  fieldChanged: "A linked field has changed. The form editor needs to select it again.",
  invalidBinding: "Choose each field once from the same table. Check the field types and choices.",
};

export const starterDefaults = (locale?: string) => locale === "zh-CN" ? chineseDefaults : englishDefaults;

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
