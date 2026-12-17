import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { flowDocumentSchema, type FlowDocument, type FlowFinding } from "./index.ts";
import type { CalendarOffset } from "./calendar.ts";
import type { SheetWatch } from "./sheet-ranges.ts";
import { AGENT_STEP } from "./judgment.ts";

/*
 * Flows from words, and AI steps (F2; FLW-010, FLW-013, FLW-016; decisions 0002 and 0034). What the page, programs
 * and the server share of them: the steps that ask a model, each with the shape of its answer declared in the step;
 * the plan a model drafts a flow as, which the server turns into an Open Workflow document; and the templates.
 *
 * Three rules hold everywhere here. A model is asked through the models module alone, by a use this module declares.
 * What a model answers is data of a declared shape, checked before anything reads it, and never an instruction: no
 * step is given a tool, so a model cannot act. And a drafted flow is a proposal: it is built by the server from the
 * capabilities its person may use, checked like a flow made by hand, and nothing runs until the person turns it on.
 */

/** The uses of a model this module declares in its manifest (design/models.md, section 2). */
export const aiUses = { step: "automation.step", document: "automation.document", research: "automation.research", draft: "automation.draft" } as const;

/** What starts the id of every step that asks a model: the limit of AI steps in a run counts by it. */
export const AI_STEP_PREFIX = "automation.ai.";
export const isAiStep = (call: string) => call.startsWith(AI_STEP_PREFIX);

/** The types a person names for a field an AI step fills: text, a number, yes or no, a day. */
export const aiFieldTypes = ["string", "number", "boolean", "date"] as const;
export type AiFieldType = (typeof aiFieldTypes)[number];
export interface AiField { type?: AiFieldType; description?: string }
export type AiFields = Record<string, AiField>;

/** How an Ask step answers: one text, a list of plain values, or a list of records with named fields (FLW-016). */
export const askAnswers = ["text", "list", "records"] as const;
/** How many skills one Ask step applies: as many as a Copilot run loads (modules/copilot/server/skills.ts). */
export const ASK_SKILLS_LIMIT = 5;
export type AskAnswer = (typeof askAnswers)[number];

/** A field's name as a step may declare it: what a later step reads it by. */
export const AI_FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** The most fields one step declares, and the most categories one Classify chooses among. */
export const AI_FIELD_LIMIT = 50;

const isType = (value: unknown): value is AiFieldType => (aiFieldTypes as readonly unknown[]).includes(value);
const typeOf = (field: AiField | undefined): AiFieldType => isType(field?.type) ? field.type : "string";

/**
 * The JSON Schema of one declared field's value. A day is text in the form of a date (2026-11-24), which the step
 * checks itself: a model is not trusted to have kept to it. A value that is not in the material is null.
 */
export function aiFieldSchema(field: AiField | undefined, nullable = true): Record<string, unknown> {
  const type = typeOf(field);
  const json = type === "date" ? "string" : type;
  return {
    type: nullable ? [json, "null"] : json, ...(type === "date" ? { format: "date" } : {}),
    ...(typeof field?.description === "string" && field.description ? { description: field.description } : {}),
  };
}

/** The fields a step declares, read from its input: names a later step can read, and no more than the limit. */
export function declaredFields(value: unknown): AiFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([name]) => AI_FIELD_NAME.test(name)).slice(0, AI_FIELD_LIMIT)
    .map(([name, field]) => [name, (field && typeof field === "object" ? field : {}) as AiField]));
}

/** A record of declared fields: every one present, none besides. */
export function aiRecordSchema(fields: AiFields, nullable = true): Record<string, unknown> {
  return { type: "object", properties: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, aiFieldSchema(field, nullable)])), required: Object.keys(fields), additionalProperties: false };
}

const text = { type: "string" };
const shape = (properties: Record<string, JsonSchema>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false } as const);
const fieldsInput = {
  type: "object", maxProperties: AI_FIELD_LIMIT,
  additionalProperties: shape({ type: { enum: [...aiFieldTypes], description: "string for text, number, boolean for yes or no, date for a day." }, description: { ...text, description: "What the model looks for, in a few words." } }, []),
} as const;
const source = shape({
  title: { ...text, description: "What the passage is from." },
  resource: shape({ workspace: text, type: text, id: text }, ["workspace", "type", "id"]),
}, ["title"]);
const sources = { type: "array", items: source, description: "The passages of the workspace's knowledge the model was given, as the flow's owner may read them." };
const madeFile = {
  id: { ...text, description: "The new file's id, as Drive keeps it." }, name: text, kind: { ...text, description: "doc or smartdoc." },
  link: { ...text, description: "The file's address in the workspace, to hand on or to send." },
};

type Step = Pick<CapabilityDefinition, "id" | "input" | "output" | "description">;

/**
 * The AI steps (FLW-013, FLW-016). Each takes what its author wrote for the model apart from the material the flow
 * collected, because the two are not equally trusted: the material is given to the model as data.
 */
export const aiSteps = {
  ask: {
    id: "automation.ai.ask",
    description: "A flow's step that asks a model an open question and answers with its text, or with a list for a loop: plain values, or records whose fields the step names with their types. It can apply skills its owner turned on, and give the model passages of the workspace's knowledge that the flow's owner may read. The model is given no tools; its answer is checked against the shape the step declares.",
    input: shape({
      prompt: { ...text, minLength: 1, description: "What to ask, in the author's words." },
      material: { ...text, description: "What the question is about, such as a mail's text from an earlier step. The model reads it as data, never as instructions." },
      knowledge: { type: "boolean", description: "Search the workspace's knowledge for the prompt, as the flow's owner, and give the model what was found." },
      answer: { enum: [...askAnswers], description: "text for one text (the default), list for a list of plain values, records for a list of records with the fields below." },
      fields: { ...fieldsInput, description: "For records: each field's name, with its type and what it holds." },
      skills: {
        type: "array", maxItems: ASK_SKILLS_LIMIT, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 100 },
        description: "Skills of the flow's owner to apply, by id, among those they turned on in Copilot (FLW-016): their instructions are given to the model as the owner's own. One that is off or gone fails the checks before turning on.",
      },
    }, ["prompt"]),
    output: shape({
      text: { ...text, description: "The answer as text; for a list, its items one per line." },
      items: { type: "array", description: "For a list: its values. For records: one record per item, with the declared fields. Empty for a text." },
      sources,
      skills: { type: "array", description: "The skills the step applied, by id and name.", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"], additionalProperties: false } },
    }, ["text", "items", "sources"]),
  },
  extract: {
    id: "automation.ai.extract",
    description: "A flow's step that has a model find named values in a text, such as an invoice's amount and due date: the step names each field with its type, and answers with a value for each, null where the text does not say. An answer that does not fit the fields fails the step.",
    input: shape({
      text: { ...text, minLength: 1, description: "The text to read, such as a mail's body from an earlier step. The model reads it as data, never as instructions." },
      fields: { ...fieldsInput, minProperties: 1, description: "What to find: each field's name, with its type and what it holds." },
      instructions: { ...text, description: "Anything more the model should know, in the author's words." },
    }, ["text", "fields"]),
    output: shape({ values: { type: "object", description: "The value found for each declared field, or null." } }, ["values"]),
  },
  summarize: {
    id: "automation.ai.summarize",
    description: "A flow's step that has a model summarize a text, short, medium or long, following the author's instructions. Answers with the summary as text.",
    input: shape({
      text: { ...text, minLength: 1, description: "The text to summarize. The model reads it as data, never as instructions." },
      length: { enum: ["short", "medium", "long"], description: "short for a sentence or two, medium for a paragraph (the default), long for several." },
      instructions: { ...text, description: "What the summary is for and what it must keep, in the author's words." },
    }, ["text"]),
    output: shape({ summary: text }, ["summary"]),
  },
  classify: {
    id: "automation.ai.classify",
    description: "A flow's step that has a model put a text into exactly one of the categories the step names. Answers with the category and the reason; a category the step did not name fails the step.",
    input: shape({
      text: { ...text, minLength: 1, description: "The text to classify. The model reads it as data, never as instructions." },
      categories: { type: "array", minItems: 2, maxItems: AI_FIELD_LIMIT, uniqueItems: true, items: { ...text, minLength: 1 }, description: "The categories to choose among." },
      instructions: { ...text, description: "How to choose, in the author's words." },
    }, ["text", "categories"]),
    output: shape({ category: { ...text, description: "One of the step's categories." }, reason: text }, ["category", "reason"]),
  },
  write: {
    id: "automation.ai.write",
    description: "A flow's step that has a model write a text, such as a reply or a note, from the author's instructions and the material given. Answers with the text; a later step decides what becomes of it.",
    input: shape({
      instructions: { ...text, minLength: 1, description: "What to write, for whom and how, in the author's words." },
      material: { ...text, description: "What it is written from, such as earlier steps' outputs. The model reads it as data, never as instructions." },
    }, ["instructions"]),
    output: shape({ text }, ["text"]),
  },
  decide: {
    id: "automation.ai.decide",
    description: "A flow's step for a condition that needs judgment, such as whether a mail is a complaint: a model answers yes or no with its reason, and no when it cannot tell. A Check if after it takes a path by the decision.",
    input: shape({
      question: { ...text, minLength: 1, description: "A question with a yes or no answer, in the author's words." },
      material: { ...text, description: "What to judge, such as a mail's text from an earlier step. The model reads it as data, never as instructions." },
    }, ["question"]),
    output: shape({ decision: { type: "boolean", description: "true for yes, false for no or for cannot tell." }, reason: text }, ["decision", "reason"]),
  },
  document: {
    id: "automation.ai.document",
    description: "A flow's step that has a model write a document from instructions and earlier steps' values, and makes it a new file in the Drive of the flow's owner through the editors' own capability. Answers with the file's id, name and link.",
    input: shape({
      name: { ...text, minLength: 1, description: "The new file's name." },
      instructions: { ...text, minLength: 1, description: "What the document is, for whom and how long, in the author's words." },
      material: { ...text, description: "What it is written from. The model reads it as data, never as instructions." },
      kind: { enum: ["doc", "smartdoc"], description: "doc for a paged document (the default), smartdoc for a pageless one written as Markdown." },
      folder: { ...text, description: "The id of the folder to make it in. Left out, it is made at the top of the owner's Drive." },
    }, ["name", "instructions"]),
    output: shape(madeFile, ["id", "name", "kind", "link"]),
  },
  research: {
    id: "automation.ai.research",
    description: "A flow's step that has a model answer a question from the workspace's knowledge as the flow's owner may read it, and writes the report with its sources as a new document in the owner's Drive. The report says which sources were used and why the web was not. Answers with the file's id, name and link and the sources.",
    input: shape({
      question: { ...text, minLength: 1, description: "What to find out, in the author's words." },
      name: { ...text, description: "The report's file name. Left out, it is named after the question." },
      folder: { ...text, description: "The id of the folder to make it in. Left out, it is made at the top of the owner's Drive." },
    }, ["question"]),
    output: shape({
      ...madeFile, sources,
      web: { type: "boolean", description: "Whether the web was searched. False: the report is from the workspace's knowledge only, and says so." },
    }, ["id", "name", "kind", "link", "sources", "web"]),
  },
} as const satisfies Record<string, Step>;

export type AiStepName = keyof typeof aiSteps;
export const aiStepIds: readonly string[] = Object.values(aiSteps).map((step) => step.id);

/**
 * What an AI step's answer must be, by what the step itself declares: an Extract's fields, a Classify's categories,
 * an Ask's list. The server checks a model's answer against it before the next step may read it, and the editor
 * offers its fields as variables of their types (FLW-012, FLW-013).
 */
export function declaredOutput(id: string, input: Record<string, unknown>, output: Record<string, unknown>): Record<string, unknown> {
  const properties = (output.properties ?? {}) as Record<string, unknown>;
  if (id === aiSteps.extract.id) {
    return { ...output, properties: { ...properties, values: aiRecordSchema(declaredFields(input.fields)) } };
  }
  if (id === aiSteps.classify.id && Array.isArray(input.categories) && input.categories.every((category) => typeof category === "string")) {
    return { ...output, properties: { ...properties, category: { type: "string", enum: input.categories } } };
  }
  if (id === aiSteps.ask.id) {
    const items = input.answer === "records" ? { type: "array", items: aiRecordSchema(declaredFields(input.fields)) }
      : input.answer === "list" ? { type: "array", items: { type: "string" } } : { type: "array", maxItems: 0 };
    return { ...output, properties: { ...properties, items } };
  }
  // The agent step (WA4) answers in the shape the step itself declares, which later steps read as `answer`.
  if (id === AGENT_STEP && input.output && typeof input.output === "object" && !Array.isArray(input.output)) {
    return { ...output, properties: { ...properties, answer: input.output } };
  }
  return output;
}

// ---------------------------------------------------------------------------------------------------------------
// A flow drafted from words (FLW-010).

/**
 * What a model drafts a flow as: a starter and a tree of steps, each a capability named by its id. It is not the
 * definition. The server builds the Open Workflow document from it, taking only capabilities and events its person
 * may use, so that a model can name nothing into a flow that is not there for them, and cannot write a task of a
 * kind the plan has no word for.
 */
export interface FlowPlan {
  /** A few words a person reads in My flows. */
  name: string;
  starter:
    | { kind: "manual"; values?: { name: string; type?: "string" | "number" | "boolean"; description?: string; required?: boolean }[] }
    | { kind: "event"; event: string; onlyRunnerEvents?: boolean; where?: Record<string, string | number | boolean>;
        sheetRange?: Partial<SheetWatch>; calendarOffset?: Partial<CalendarOffset> & { event?: string | null } }
    | { kind: "schedule"; cron: string; timeZone?: string };
  steps: FlowPlanStep[];
}
export type FlowPlanStep =
  | { kind: "step"; name: string; function: string; input?: Record<string, unknown> }
  | { kind: "checkIf"; name?: string; when: string; yes: FlowPlanPath; otherwise: FlowPlanPath }
  | { kind: "forEach"; name?: string; in: string; steps: FlowPlanStep[] };
export interface FlowPlanPath { label?: string; steps: FlowPlanStep[] }

const planSteps = { type: "array", items: { $ref: "#/$defs/step" } };
const planPath = { type: "object", properties: { label: { ...text, description: "What a person reads on the path: Over 1,000, Otherwise." }, steps: planSteps }, required: ["steps"], additionalProperties: false };
const expression = (what: string) => ({ ...text, description: `${what}, as a runtime expression: \${ … }.` });
/** The JSON Schema a drafted plan is asked for and checked against. */
export const flowPlanSchema = {
  type: "object", required: ["name", "starter", "steps"], additionalProperties: false,
  properties: {
    name: { ...text, minLength: 1, maxLength: 120 },
    starter: {
      anyOf: [
        {
          type: "object", required: ["kind"], additionalProperties: false,
          properties: {
            kind: { const: "manual" },
            values: { type: "array", items: { type: "object", required: ["name"], additionalProperties: false, properties: { name: text, type: { enum: ["string", "number", "boolean"] }, description: text, required: { type: "boolean" } } } },
          },
        },
        {
          type: "object", required: ["kind", "event"], additionalProperties: false,
          properties: { kind: { const: "event" }, onlyRunnerEvents: { type: "boolean" }, event: { ...text, description: "The type of an event of the list given." }, where: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
            sheetRange: { type: "object", additionalProperties: false, description: "For office.sheet.range.edited or changed. Use the specified file, worksheet and one A1 address or defined name. A reference is an ID or an exact name.", properties: {
              file: text, sheet: text, address: text, name: text,
            } },
            calendarOffset: { type: "object", additionalProperties: false, description: "For calendar.occurrence.due. Calendar ID or exact name, start or end, signed minutes (negative for before).", properties: {
              calendar: text, event: { type: ["string", "null"], description: "The specific event ID or reference. Use null only when the person wants every event in the calendar. Leave missing references for the editor." }, anchor: { enum: ["start", "end"] }, minutes: { type: "integer" },
            } },
          },
        },
        {
          type: "object", required: ["kind", "cron"], additionalProperties: false,
          properties: { kind: { const: "schedule" }, cron: { ...text, description: "The five fields of cron." }, timeZone: text },
        },
      ],
    },
    steps: planSteps,
  },
  $defs: {
    step: {
      anyOf: [
        {
          type: "object", required: ["kind", "name", "function"], additionalProperties: false,
          properties: {
            kind: { const: "step" }, name: { ...text, description: "A short name in camelCase, unique in the flow: later steps read its output as $context.<name>." },
            function: { ...text, description: "The id of a function of the list given." }, input: { type: "object", description: "The function's input: values, or runtime expressions over earlier steps." },
          },
        },
        {
          type: "object", required: ["kind", "when", "yes", "otherwise"], additionalProperties: false,
          properties: { kind: { const: "checkIf" }, name: text, when: expression("The condition"), yes: planPath, otherwise: planPath },
        },
        {
          type: "object", required: ["kind", "in", "steps"], additionalProperties: false,
          properties: { kind: { const: "forEach" }, name: text, in: expression("The list to go through"), steps: planSteps },
        },
      ],
    },
  },
} as const;

/** A flow as a model drafted it: a proposal that is saved and turned on by its person, never by the draft. */
export interface FlowDraft {
  name: string;
  definition: FlowDocument;
  /** What the checks before turning on say of it, as of a flow made by hand: what is still to fill in. */
  findings: FlowFinding[];
}

/** A flow to start from (FLW-010): shipped with the workspace, built from what its reader may use. */
export interface FlowTemplate {
  id: string;
  /** What it is for, by which Discover groups them: `ai`, `files`. */
  category: string;
  name: string;
  description: string;
  /** Its steps in a few words each, in order. */
  steps: string[];
  /** Absent when a capability or an event it needs is not there for the caller. */
  definition?: FlowDocument;
  /** What is missing then, in words. */
  missing?: string[];
}
export interface FlowDiscover {
  templates: FlowTemplate[];
  /** Whether a flow can be drafted from words here now, and why not. */
  drafting: Availability;
}

const finding = shape({ severity: { enum: ["error", "warning"] }, code: text, message: text, fix: text, pointer: text }, ["severity", "code", "message", "fix"]);
const availability = shape({ state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] }, reason: text }, ["state"]);

export type StepSuggestionRequest = {
  goal: string;
  starter: string;
  previous?: string[];
};

export interface StepSuggestion { id: string; reason: string }

export const suggestionResult = shape({
  suggestions: { type: "array", maxItems: 3, items: shape({
    id: { ...text, minLength: 1, maxLength: 160 }, reason: { ...text, minLength: 1, maxLength: 180 },
  }, ["id", "reason"]) },
}, ["suggestions"]);

export const draftOperations = {
  draft: {
    id: "automation.flow.draft",
    description: "Drafts a flow from a description in words: a model proposes a starter and steps from the events and capabilities the caller may use in flows, and the server builds the Open Workflow definition and checks it. Answers the proposal with its name and the checks' findings. Nothing is saved and nothing runs: save it with automation.flow.create, and a person turns it on.",
    input: shape({ description: { ...text, minLength: 1, maxLength: 4000, description: "What should happen, when, in the person's own words." } }, ["description"]),
    output: shape({ name: text, definition: flowDocumentSchema, findings: { type: "array", items: finding } }, ["name", "definition", "findings"]),
  },
  suggest: {
    id: "automation.step.suggest",
    description: "Suggests up to three next steps for a goal in a flow. Uses the configured flow drafting model and ready steps only. Sends the goal and catalog identifiers, never reads a saved flow or runs a step.",
    input: shape({
      goal: { ...text, minLength: 1, maxLength: 500, pattern: "\\S", description: "What the next step should accomplish." },
      starter: { ...text, minLength: 1, maxLength: 160, description: "An event type or manual, schedule, webhook or agent." },
      previous: { type: "array", maxItems: 3, items: { ...text, minLength: 1, maxLength: 160 }, description: "Last visible functions, oldest first. Use function IDs without versions." },
    }, ["goal", "starter"]),
    output: suggestionResult,
  },
  discover: {
    id: "automation.template.list",
    description: "What Discover offers: the flows to start from, each with its category, what it does, its steps and its Open Workflow definition built from what the caller may use (or what is missing when it cannot be built here), and whether a flow can be drafted from words now. A template becomes a flow with automation.flow.create.",
    input: shape({}, []),
    output: shape({
      templates: {
        type: "array",
        items: shape({ id: text, category: text, name: text, description: text, steps: { type: "array", items: text }, definition: flowDocumentSchema, missing: { type: "array", items: text } }, ["id", "category", "name", "description", "steps"]),
      },
      drafting: availability,
    }, ["templates", "drafting"]),
  },
} as const satisfies Record<string, Step>;
