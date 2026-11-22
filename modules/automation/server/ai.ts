import { flowOperations, type FlowDocument, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import { exportAs, uniqueName } from "@open-workspace/automation-contracts/tree";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService, ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { DocumentFlows } from "./documents.ts";

/*
 * Flows and models (F2; FLW-010, FLW-013; decision 0018). Every call of a model goes through the models module, by
 * two uses this module declares: `automation.step` for the AI steps a flow runs, and `automation.draft` for a flow
 * described in words. The AI steps take Workspace Studio's names where they mean the same: Ask, Extract, Summarize,
 * Classify, Write and Decide; each answers in a declared shape, so the steps after it read its fields as variables.
 * Decide answers yes or no with its reason, and a Check if after it takes the path its answer names.
 *
 * Describing a flow: the model is shown the functions the person may use and the events that may start a flow, and
 * answers with an Open Workflow document. The server saves it as a draft that is off, checks it, and answers with
 * what the checks found; nothing runs (decision 0002: a model writes a definition and runs nothing).
 */

export const modelUses: ModelUseDeclaration[] = [
  { id: "automation.step", kind: "chat", needs: ["structured-output"], label: "Flows: AI steps", priority: "batch",
    description: "Runs a flow's AI steps (Ask, Extract, Summarize, Classify, Write, Decide), each answering in the shape the step declares." },
  { id: "automation.draft", kind: "chat", needs: ["structured-output"], label: "Flows: describing a flow",
    description: "Drafts a flow's definition from what a person describes in words, from the steps and starters they may use. The draft runs nothing." },
];

const base = {
  version: 1, module: "automation", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: true,
  channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
} as const;
const text = (description: string) => ({ type: "string", minLength: 1, maxLength: 100_000, description });
const shape = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({ type: "object", properties, required, additionalProperties: false });

const SYSTEM = "You are a step of a flow in Open Workspace. Answer only from what you are given. Be brief and exact. Answer in the language of the text you are given.";

export function aiCapabilities(models: ModelService | undefined): Capability[] {
  const availability = (context: ExecutionContext): Availability | Promise<Availability> =>
    models ? models.available("automation.step", context) : { state: "not_configured", reason: "No module that calls models is loaded. Load the models module and connect a model in Admin › Apps › AI models." };
  const ask = async (prompt: string, output: JsonSchema, context: ExecutionContext) => {
    if (!models) throw new WorkspaceError("not_configured", "No module that calls models is loaded.");
    const answer = await models.generate({ use: "automation.step", messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }], output, priority: "batch" }, context);
    return answer.output as Record<string, unknown>;
  };
  const step = <Input,>(definition: Omit<CapabilityDefinition, keyof typeof base | "version" | "module"> & Partial<CapabilityDefinition>, run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability =>
    ({ definition: { ...base, ...definition } as CapabilityDefinition, availability, run: run as Capability["run"] });

  return [
    step<{ prompt: string; context?: string }>({
      id: "automation.ai.ask",
      description: "Ask, an AI step of flows: answers a question or does what the prompt asks, from the prompt and the context given, with the model the organization chose for flows. Answers with the text of the answer. Nothing is kept of the prompt or the answer.",
      input: shape({ prompt: text("What to ask, in words."), context: text("What to answer from: an earlier step's text, a mail, a document.") }, ["prompt"]),
      output: shape({ answer: { type: "string" } }, ["answer"]),
    }, async ({ prompt, context: given }, context) => {
      const answer = await ask(`${prompt}${given ? `\n\nContext:\n${given}` : ""}`, shape({ answer: { type: "string" } }, ["answer"]), context);
      return { answer: String(answer.answer ?? "") };
    }),
    step<{ text: string; fields: Record<string, { type?: string; description?: string }> }>({
      id: "automation.ai.extract",
      description: "Extract, an AI step of flows: reads a text and answers with the fields asked for, each of the type it declares (text, number, whole number, yes or no), or null where the text does not say. The steps after it read each field as a variable of its type.",
      input: shape({
        text: text("The text to read: a mail, a document, an earlier step's answer."),
        fields: {
          type: "object", minProperties: 1, maxProperties: 30, description: "The fields to find, each by name with its type and what it is, such as {\"amount\": {\"type\": \"number\", \"description\": \"The invoice's total\"}}.",
          additionalProperties: { type: "object", properties: { type: { enum: ["string", "number", "integer", "boolean"] }, description: { type: "string" } }, additionalProperties: false },
        },
      }, ["text", "fields"]),
      output: shape({ values: { type: "object", description: "Each field asked for, by its name." } }, ["values"]),
    }, async ({ text: given, fields }, context) => {
      const properties = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, { type: [field.type ?? "string", "null"], ...(field.description ? { description: field.description } : {}) }]));
      const answer = await ask(`Find these fields in the text: ${Object.entries(fields).map(([name, field]) => `${name} (${field.type ?? "string"}${field.description ? `: ${field.description}` : ""})`).join(", ")}. Use null where the text does not say.\n\nText:\n${given}`,
        shape({ values: shape(properties, Object.keys(properties)) }, ["values"]), context);
      return { values: answer.values ?? {} };
    }),
    step<{ text: string; length?: "short" | "medium" | "long" }>({
      id: "automation.ai.summarize",
      description: "Summarize, an AI step of flows: answers with a summary of the text given, short (a sentence), medium (a paragraph, the default) or long (a few paragraphs), in the text's language. The steps after it read the summary as text.",
      input: shape({ text: text("The text to summarize."), length: { enum: ["short", "medium", "long"], description: "How long the summary is." } }, ["text"]),
      output: shape({ summary: { type: "string" } }, ["summary"]),
    }, async ({ text: given, length = "medium" }, context) => {
      const words = { short: "one sentence", medium: "one paragraph", long: "a few paragraphs" }[length];
      return { summary: String((await ask(`Summarize the text in ${words}.\n\nText:\n${given}`, shape({ summary: { type: "string" } }, ["summary"]), context)).summary ?? "") };
    }),
    step<{ text: string; categories: string[] }>({
      id: "automation.ai.classify",
      description: "Classify, an AI step of flows: puts a text in one of the categories given and says why. Answers with the category, one of those given, and the reason; a Check if after it takes a path by the category.",
      input: shape({ text: text("The text to classify."), categories: { type: "array", minItems: 2, maxItems: 30, uniqueItems: true, items: { type: "string", minLength: 1 }, description: "The categories to choose from." } }, ["text", "categories"]),
      output: shape({ category: { type: "string" }, reason: { type: "string" } }, ["category", "reason"]),
    }, async ({ text: given, categories }, context) => {
      const answer = await ask(`Put the text in exactly one of these categories: ${categories.join(", ")}. Say why in a sentence.\n\nText:\n${given}`,
        shape({ category: { type: "string", enum: categories }, reason: { type: "string" } }, ["category", "reason"]), context);
      const category = categories.includes(String(answer.category)) ? String(answer.category) : categories[0];
      return { category, reason: String(answer.reason ?? "") };
    }),
    step<{ instructions: string; context?: string }>({
      id: "automation.ai.write",
      description: "Write, an AI step of flows: writes a text as the instructions say (a reply, a message, a paragraph for a document), from the context given. Answers with the text, which the steps after it send or put where they say.",
      input: shape({ instructions: text("What to write, for whom, in what tone."), context: text("What to write from.") }, ["instructions"]),
      output: shape({ text: { type: "string" } }, ["text"]),
    }, async ({ instructions, context: given }, context) => ({
      text: String((await ask(`${instructions}${given ? `\n\nContext:\n${given}` : ""}`, shape({ text: { type: "string" } }, ["text"]), context)).text ?? ""),
    })),
    step<{ question: string; context?: string }>({
      id: "automation.ai.decide",
      description: "Decide, an AI step of flows: answers a yes or no question about the context given, with its reason, for a Check if that needs judgment (is this mail a complaint?). Answers with yes or no and the reason, which the run shows beside the path taken.",
      input: shape({ question: text("The question, answered yes or no."), context: text("What to decide about.") }, ["question"]),
      output: shape({ answer: { enum: ["yes", "no"] }, reason: { type: "string" } }, ["answer", "reason"]),
    }, async ({ question, context: given }, context) => {
      const answer = await ask(`Answer yes or no, and say why in a sentence: ${question}${given ? `\n\nContext:\n${given}` : ""}`,
        shape({ answer: { enum: ["yes", "no"] }, reason: { type: "string" } }, ["answer", "reason"]), context);
      return { answer: answer.answer === "no" ? "no" : "yes", reason: String(answer.reason ?? "") };
    }),
  ];
}

/** A draft as a model writes it, made into a definition the editor draws: every call exports its output, names are unique. */
export function tidied(definition: FlowDocument): FlowDocument {
  const taken = new Set<string>();
  const document = { ...definition, do: [] as FlowTasks };
  const visit = (tasks: unknown): FlowTasks => (Array.isArray(tasks) ? tasks : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    return Object.entries(entry as Record<string, FlowTask>).map(([given, task]) => {
      const name = taken.has(given) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(given) ? uniqueName(document, given, taken) : given;
      taken.add(name);
      const next: FlowTask = { ...task };
      if ("call" in next && !next.export) next.export = exportAs(name);
      if ("do" in next) (next as { do: FlowTasks }).do = visit((next as { do: unknown }).do);
      return { [name]: next };
    });
  });
  document.do = visit(definition.do);
  return document;
}

const DRAFT_GUIDE = `Answer with an Open Workflow DSL 1.0 document as "definition" and a short title. Rules:
- "schedule": {"on": {"one": {"with": {"type": "<event type>"}}}} for a flow an event starts; leave schedule out for a flow a person runs.
- "do" is a list of steps; each step is {"<name>": <task>}, names in camelCase, unique.
- A step calls a function: {"call": "<function name>", "with": {<inputs>}}. Use only the functions listed.
- Read the starting event as \${ $workflow.input[0].data.<field> } and an earlier step's output as \${ $context.<step name>.<field> }.
- A condition (Check if) is a "do" step whose list is a "switch" step followed by one "do" step per path: {"checkIf": {"do": [{"condition": {"switch": [{"yes": {"when": "\${ <jq condition> }", "then": "yes"}}, {"no": {"then": "no"}}]}}, {"yes": {"do": [<steps>], "then": "exit", "metadata": {"label": "<words>"}}}, {"no": {"do": [<steps>], "metadata": {"label": "Otherwise"}}}]}}.
- Repeat over a list with {"for": {"each": "item", "in": "\${ <list> }", "at": "index"}, "do": [<steps>]}.`;

export function draftCapability(flows: DocumentFlows, models: ModelService | undefined, events: Events): Capability {
  const op = flowOperations.draft;
  return {
    definition: {
      version: 1, module: "automation", id: op.id, kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: true,
      channels: ["http", "mcp", "cli"], requires: { scopes: ["write"] },
      leftOut: { automation: "Not a step of flows: describing a flow makes a flow, which people and the apps acting for them do, not other flows." },
      description: "Describes a flow in words and has the model the organization chose draft it: from the steps and starters the caller may use, an Open Workflow definition is saved as a new flow that is off, and checked. Answers with the flow and what the checks found. Nothing runs until a person turns it on.",
      input: op.input, output: op.output,
    },
    availability: (context) => models ? models.available("automation.draft", context) : { state: "not_configured", reason: "No module that calls models is loaded." },
    async run(input, context) {
      const { description, name } = input as { description: string; name?: string };
      if (!models) throw new WorkspaceError("not_configured", "No module that calls models is loaded.");
      const functions = (await flows.functions(context)).filter((entry) => entry.availability.state === "ready");
      const catalog = functions.map((entry) => `- ${entry.name}: ${entry.description.split(". ")[0]}. Inputs: ${Object.entries((entry.input.properties ?? {}) as Record<string, { type?: unknown }>)
        .map(([field, schema]) => `${field}${((entry.input.required ?? []) as string[]).includes(field) ? "*" : ""} (${[schema.type].flat().filter(Boolean).join("|") || "any"})`).join(", ")}`).join("\n");
      const starters = events.definitions().filter((event) => !event.type.startsWith("workspace.") && !event.type.startsWith("automation.")).map((event) => `- ${event.type}: ${event.description}`).join("\n");
      const answer = await models.generate({
        use: "automation.draft",
        messages: [
          { role: "system", content: `You draft flows for Open Workspace. ${DRAFT_GUIDE}\n\nFunctions:\n${catalog}\n\nEvents that may start a flow:\n${starters}` },
          { role: "user", content: description },
        ],
        output: { type: "object", required: ["title", "definition"], properties: { title: { type: "string" }, definition: { type: "object" } } },
      }, context);
      const drafted = answer.output as { title?: string; definition?: FlowDocument } | undefined;
      if (!drafted?.definition || typeof drafted.definition !== "object") throw new WorkspaceError("unavailable", "The model did not answer with a flow. Describe it again, or build it by hand.");
      const definition = tidied(drafted.definition);
      const flow = await flows.create(definition, name ?? drafted.title, context);
      const { findings } = await flows.verify(context, flow.definition);
      return { flow, findings };
    },
  };
}
