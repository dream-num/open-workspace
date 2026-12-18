import { defaultPostSubmit } from "@open-workspace/forms-contracts";
import { chineseDefaults } from "./starters.zh-CN.ts";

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
