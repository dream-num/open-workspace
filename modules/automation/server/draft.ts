import { DATA_SYNC_STEP } from "@open-workspace/automation-contracts/data-sync";
import { addressedGoalPlan } from "./addressed-goals.ts";
import { chineseMeetingPlans, meetingTemplates } from "./meeting-templates.ts";
import { englishStarterWords } from "./starter-words.ts";
import { chineseStarterWords, draftActionNames, draftKeywords } from "./starter-words.zh-CN.ts";
import { secretaryTemplates } from "./secretary-templates.ts";
import { knowledgeGraphCapabilities, type GraphContext } from "@open-workspace/core/knowledge";
import { Ajv } from "ajv";
import { isDeepStrictEqual } from "node:util";
import { FLOW_PERSONAL_EVENT_METADATA, FLOW_SCHEDULE_METADATA, flowDslVersion, flowFunctionName, type FlowDocument, type FlowFinding, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import {
  aiSteps, aiUses, draftOperations, flowPlanSchema, type FlowDiscover, type FlowDraft, type FlowPlan, type FlowPlanPath, type FlowPlanStep, type FlowTemplate,
} from "@open-workspace/automation-contracts/ai";
import { isExpression, valueOf } from "@open-workspace/automation-contracts/expression";
import { isSheetRangeEvent, withSheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import { withCalendarOffset } from "@open-workspace/automation-contracts/calendar";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { resolveDraftScope } from "./draft-scope.ts";
import { exportAs, uniqueName } from "@open-workspace/automation-contracts/tree";
import type { Availability, CapabilityDefinition, CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";

/*
 * A flow drafted from words, and the flows to start from (F2; FLW-010; decision 0002: a model drafts a definition
 * and runs nothing).
 *
 * A model is not asked for a definition. It is asked for a plan: a starter and a tree of steps, each naming a
 * capability by its id, in a shape that has words for a step, a Check if and a loop and for nothing else. The
 * definition is built here, by code, from that plan and the catalog as the person asking sees it on the way in of
 * flows: a capability that is not installed, not offered to flows, kept from them by the organization, not ready, or
 * not the person's to call is not in the list the model is given, and a plan that names one is not built. The same
 * holds for the event that starts it. What is built is then checked by the checks of every flow (`verifyFlow`), as
 * the person, and answered as a proposal with what they found. Nothing is saved and nothing runs: the person reads
 * the flowchart, saves it, and turns it on themselves, where the checks run again.
 *
 * The templates are plans too, built by the same code from what their reader may use.
 */

/** How many steps a plan may hold before the organization's own limit is asked, and how deep its paths may nest. */
const PLAN_DEPTH = 8;
/** How often a model is asked again when its plan could not be built, with the reasons. */
const ATTEMPTS = 2;

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false });
const validPlan = ajv.compile(flowPlanSchema);

// Providers can loop on recursive JSON schemas. Supply the top-level fields, then validate
// every branch and loop locally against the full recursive contract before building a draft.
const modelPlan = {
  type: "object", required: flowPlanSchema.required, additionalProperties: false,
  properties: {
    ...flowPlanSchema.properties,
    steps: { type: "array", items: { type: "object", description: "A step, checkIf, or forEach. Nested steps use the same shape." } },
  },
};

export interface PlanCatalog {
  /** The capabilities the plan may name, by id: those its person may use in flows now. */
  functions: ReadonlyMap<string, Pick<CapabilityDefinition, "id" | "version">>;
  /** The events it may start on, by type. */
  events: ReadonlyMap<string, Pick<EventDefinition, "type">>;
  /** The most steps a flow may have. */
  steps: number;
}

/** A condition or a list as the DSL writes it: an expression in `${ }`, put there when a model left the marks out. */
const wrap = (source: string) => isExpression(source as unknown) ? source : `\${ ${source.trim()} }`;

/**
 * Builds the Open Workflow document of a plan, from the catalog alone. Answers what could not be built, in words a
 * model or a person can act on; a plan with any such problem gives no document.
 */
export function buildPlan(plan: FlowPlan, catalog: PlanCatalog, namespace: string): { definition?: FlowDocument; problems: string[] } {
  const problems: string[] = [];
  const title = plan.name.trim().slice(0, 120) || "Untitled flow";
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow";
  const head: FlowDocument = { document: { dsl: flowDslVersion, namespace, name: slug, version: "1.0.0", title }, do: [] };
  const names = new Map<string, string>();
  const taken = new Set<string>();
  const named = (base: string) => { const name = uniqueName(head, base, taken); taken.add(name); return name; };
  let count = 0;

  const sequence = (steps: FlowPlanStep[], depth: number): FlowTasks => {
    if (depth > PLAN_DEPTH) { problems.push(`The plan nests paths more than ${PLAN_DEPTH} deep.`); return []; }
    const tasks: FlowTasks = [];
    for (const step of steps) {
      count += 1;
      if (step.kind === "step") {
        const id = step.function.split(":")[0];
        const found = catalog.functions.get(id);
        if (!found) { problems.push(`${step.function} is not a function of the list: use only the ids given.`); continue; }
        const name = named(step.name);
        const input = step.input ?? {};
        const args = id === "automation.decision.ask" ? approvalInput(input, names, problems) : input;
        tasks.push({ [name]: { call: flowFunctionName(found), with: args, export: exportAs(name) } });
        names.set(step.name, name);
      } else if (step.kind === "checkIf") {
        const name = named(step.name ?? "checkIf");
        const condition = named(`${name}Condition`);
        const yes = named(`${name}Yes`);
        const no = named(`${name}No`);
        const path = (given: FlowPlanPath, fallback: string) => ({ label: given.label?.trim() || fallback, steps: sequence(given.steps ?? [], depth + 1) });
        const taken1 = path(step.yes, "Yes");
        const taken2 = path(step.otherwise, "Otherwise");
        tasks.push({ [name]: { do: [
          { [condition]: { switch: [{ [yes]: { when: wrap(step.when), then: yes } }, { [no]: { then: no } }] } },
          { [yes]: { do: taken1.steps, then: "exit", metadata: { label: taken1.label } } as FlowTask },
          { [no]: { do: taken2.steps, metadata: { label: taken2.label } } as FlowTask },
        ] } });
      } else {
        const name = named(step.name ?? "forEach");
        tasks.push({ [name]: { for: { each: "item", in: wrap(step.in), at: "index" }, do: sequence(step.steps ?? [], depth + 1) } });
      }
    }
    return tasks;
  };

  let definition: FlowDocument = { ...head };
  const { starter } = plan;
  if (starter.kind === "event") {
    if (starter.onlyRunnerEvents) definition.document.metadata = { ...definition.document.metadata, [FLOW_PERSONAL_EVENT_METADATA]: true };
    if (!catalog.events.has(starter.event)) problems.push(`${starter.event} is not an event of the list: use only the types given, or a manual starter.`);
    else if (starter.sheetRange || starter.calendarOffset) {
      if ((starter.sheetRange && !isSheetRangeEvent(starter.event)) || (starter.calendarOffset && starter.event !== calendarOccurrenceDue.type) || Object.keys(starter.where ?? {}).length) {
        problems.push("Use one range or calendar offset on its matching event, with all its restrictions in that scope.");
      } else if (starter.sheetRange) definition = withSheetWatch(definition, starter.event, starter.sheetRange);
      else if (starter.calendarOffset) {
        const { event, ...offset } = starter.calendarOffset;
        definition = withCalendarOffset(definition, offset, event === null ? undefined : event ?? "");
      }
    }
    else definition.schedule = { on: { one: { with: { type: starter.event, ...(starter.where && Object.keys(starter.where).length ? { data: starter.where } : {}) } } } };
  } else if (starter.kind === "schedule") {
    definition.schedule = { cron: starter.cron };
    if (starter.timeZone) definition.document = { ...definition.document, metadata: { [FLOW_SCHEDULE_METADATA]: { timeZone: starter.timeZone } } };
  } else if (starter.values?.length) {
    const values = starter.values.filter((value) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value.name));
    definition.input = { schema: { format: "json", document: {
      type: "object",
      properties: Object.fromEntries(values.map((value) => [value.name, { type: value.type ?? "string", ...(value.description ? { description: value.description } : {}) }])),
      required: values.filter((value) => value.required).map((value) => value.name),
    } } };
  }
  definition.do = sequence(plan.steps, 1);
  if (count > catalog.steps) problems.push(`The plan has ${count} steps; a flow here has ${catalog.steps} at most.`);
  if (!count) problems.push("The plan has no steps.");
  return problems.length ? { problems } : { definition, problems };
}

// Members may propose this published operation under the service's authority. Editing an executable part
// produces an ordinary administrator-run flow, even when its editable template marker was preserved.
const reportTemplate = "meeting-report-delivery";
const reportCatalog: PlanCatalog = {
  functions: new Map(["office.doc.read", "mail.message.send"].map(id => [id, { id, version: 1 }])),
  events: new Map(), steps: 2,
};
const reportPlans = [meetingTemplates.find(template => template.id === reportTemplate)!.plan, chineseMeetingPlans.get(reportTemplate)!]
  .map(plan => buildPlan(plan, reportCatalog, "workspace").definition!);

export function isReportDelivery(definition: FlowDocument) {
  const { document, ...operation } = definition;
  if (!isDeepStrictEqual(document.metadata, { meetingReportDelivery: true })) return false;
  return reportPlans.some(({ do: steps, input }) => isDeepStrictEqual(operation, { do: steps, input }));
}

/** A schema's fields in a line each, for a model: their names, types and what they hold. */
function fieldsOf(schema: Record<string, unknown> | undefined): Record<string, string> {
  const properties = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema?.required ?? []) as string[]);
  const fields = Object.entries(properties).sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
  return Object.fromEntries(fields.slice(0, 12).map(([name, field]) => {
    const type = Array.isArray(field.enum) && JSON.stringify(field.enum).length < 160 ? `one of ${field.enum.map((value) => JSON.stringify(value)).join(", ")}` : [field.type].flat().filter(Boolean).join(" or ") || "any";
    const says = typeof field.description === "string" ? `: ${field.description.slice(0, 90)}` : "";
    return [name, `${type}${required.has(name) ? ", required" : ""}${says}`];
  }));
}

const firstSentence = (text: string) => (/^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).slice(0, 240);

// Rank before expanding schemas. Only the prompt is bounded, the full authorized catalog still validates the plan.
function relevant(description: string, preferred: ReadonlySet<string>) {
  const words = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const terms = new Set(words(description).filter(term => term.length > 1 && !/^(the|and|this|that|when|then|from|with|into|in|on|for|of|to|an|it|is|me|my|if|flow)$/.test(term)));
  for (const [keyword, value] of Object.entries(draftKeywords)) {
    if (description.includes(keyword)) for (const term of words(value)) terms.add(term);
  }
  const matches = (value: string) => [...new Set(words(value))].filter(word => terms.has(word)).length;
  const rank = (id: string, detail: string) => (description.includes(id) ? 1000 : 0) + matches(id) * 10 + matches(firstSentence(detail))
    + (id === aiSteps.ask.id ? 2 : 0) + (preferred.has(id) ? 8 : 0);
  return function select<T, U>(items: T[], score: (item: T, ranker: typeof rank) => number, show: (item: T) => U, limit: number, budget: number) {
    const ordered = items.map(item => ({ item, score: score(item, rank) }));
    if (items.length > limit) ordered.sort((a, b) => b.score - a.score);
    const result: U[] = [];
    for (const { item, score } of ordered) {
      if (result.length === limit || budget < 100 || (items.length > limit && result.length >= 3 && !score)) break;
      const row = show(item);
      const size = JSON.stringify(row).length;
      if (size > budget) continue;
      result.push(row);
      budget -= size;
    }
    return result;
  };
}

// Build the same variable chip as the editor when a model puts a label before a result.
// Only interpolate a text result from a known earlier step. Keep arbitrary expressions out of literals.
function approvalInput(input: Record<string, unknown>, names: Map<string, string>, problems: string[]) {
  const { message, approvers } = input;
  if (Array.isArray(approvers) && approvers.some(person => person === "me" || person === "self")) {
    problems.push("Do not use me or self as a person ID. Omit approvers for the person running the flow.");
  }
  if (typeof message !== "string") return input;
  const text = /^([^$]*)\$\{\s*\$context\.([\p{L}\p{N}_-]+)\.text\s*\}([^$]*)$/u.exec(message);
  const step = text && names.get(text[2]);
  if (text && step) {
    const reference = { variable: "context", path: [step, "text"] };
    const pieces = [text[1], reference, text[3]].filter(Boolean);
    return { ...input, message: valueOf(pieces) };
  }
  if (/\$\{\s*\$(context|workflow)\./.test(message) && !isExpression(message)) {
    problems.push("Use the expression alone as the approval message, without any prefix or suffix.");
  }
  return input;
}

// Ask can also rewrite text. Keep the person's named action (and its skill picker) when
// a provider chooses Write for a single plain text request. Both export the same text field.
function keepNamedAsk(plan: FlowPlan) {
  if (plan.steps.some(step => step.kind !== "step")) return;
  const ai = plan.steps.filter(step => step.kind === "step" && step.function.startsWith("automation.ai."));
  const [step] = ai;
  if (ai.length !== 1 || step.kind !== "step" || step.function !== aiSteps.write.id || !step.input) return;
  const { instructions, ...rest } = step.input;
  if (typeof instructions !== "string" || Object.keys(rest).some(key => key !== "material")) return;
  step.function = aiSteps.ask.id;
  step.input = { prompt: instructions, ...rest };
}

const PLAN_RULES = [
  "You draft automations, called flows, for a person in Open Workspace. You are given the events a flow may start on and the functions it may call. Answer with a plan as JSON that fits the schema you are given, and nothing else. You run nothing: the person reads your plan as a flowchart and decides.",
  "Rules of a plan:",
  "- The starter is an event of the list, a schedule (cron), or manual. For a manual start use exactly {\"kind\":\"manual\"} with optional values. Never use manual as an event name.",
  "- Use office.sheet.range.edited or office.sheet.range.changed with sheetRange for a worksheet region. Keep the given workbook, worksheet, A1 address or defined name. For a meeting-relative starter use calendar.occurrence.due with calendarOffset, the specified calendar, start/end and signed minutes. Keep any specific event reference. Set event to null only when the person means every event on that calendar. Use exact names or supplied IDs, leave missing fields for the editor, and never substitute a broader event.",
  '- A step is {"kind":"step","name":"shortName","function":"function.id","input":{}}. A branch is {"kind":"checkIf","when":"expression","yes":{"steps":[]},"otherwise":{"steps":[]}}. A loop is {"kind":"forEach","in":"expression","steps":[]}.',
  "- A step calls one function of the list by its id. Never name a function or an event that is not in the list. When no function does what is asked, leave that part out.",
  "- A step's input is the function's input fields. A value is a literal, or a runtime expression in ${ } that reads what came before: ${ $workflow.input[0].data.<field> } for a field of the starting event, ${ $workflow.input.<name> } for a manual value, ${ $context.<stepName>.<field> } for a field of an earlier step's output, ${ $item.<field> } inside forEach. Text with values in it is written ${ \"Invoice from \\($context.read.from)\" }.",
  "- A checkIf takes one path when its condition holds and the other otherwise: ${ $context.extract.values.amount > 1000 }. A forEach repeats its steps for each item of a list.",
  "- For judgment or for reading free text use the AI functions (their ids start with automation.ai.): extract for named values, decide for a yes or no, summarize, classify, write, ask. Put what an earlier step gave into their text or material field, and your own words into their instructions.",
  "- Leave an input out when only the person can know it, such as which file or which conversation: the person fills it in.",
].join("\n");

export interface DraftOptions {
  proactive?(context: ExecutionContext): Promise<boolean>;
  models?: ModelService;
  registry: CapabilityRegistry;
  events(): EventDefinition[];
  blocked(workspace: string): Promise<readonly string[]>;
  allowed(workspace: string): Promise<boolean>;
  limits(workspace: string): Promise<{ steps: number }>;
  verify(context: ExecutionContext, definition: FlowDocument): Promise<{ findings: FlowFinding[] }>;
}

export function startDrafts(options: DraftOptions) {
  const { models, registry } = options;

  /** What the caller may build a flow from now: the steps as flows are offered them, and the events that start one. */
  async function catalogFor(context: ExecutionContext) {
    const blocked = new Set(await options.blocked(context.workspace));
    const entries = (await registry.catalog({ ...context, channel: "automation" }))
      .filter((entry) => entry.channels.includes("automation") && !blocked.has(entry.module) && entry.availability.state === "ready");
    const events = options.events().filter((event) => !blocked.has(event.type.split(".")[0]));
    const { steps } = await options.limits(context.workspace);
    const catalog: PlanCatalog = { functions: new Map(entries.map((entry) => [entry.id, entry])), events: new Map(events.map((event) => [event.type, event])), steps };
    return { entries, events, catalog };
  }

  // Optional: keep drafting and discovery usable with no Knowledge, no agent or no grants.
  async function explore(context: ExecutionContext, catalog: PlanCatalog, query?: string) {
    const id = knowledgeGraphCapabilities.context.id;
    if (!catalog.functions.has(id) || context.actor.kind !== "person" || context.delegation) return;
    try {
      if (!await options.proactive?.(context)) return;
      return await registry.execute(id, query ? { query: query.slice(0, 4096) } : {}, { ...context, idempotencyKey: undefined }) as GraphContext;
    } catch {
      return undefined;
    }
  }

  const drafting = async (context: ExecutionContext): Promise<Availability> =>
    models ? models.available(aiUses.draft, context) : { state: "not_configured", reason: "Describing a flow in words needs the models module, which this server has not loaded." };

  async function draft(description: string, context: ExecutionContext, signal?: AbortSignal): Promise<FlowDraft> {
    if (!models) throw new WorkspaceError("not_configured", "Describing a flow in words needs the models module, which this server has not loaded.");
    if (!await options.allowed(context.workspace)) throw new WorkspaceError("forbidden", "Your organization does not let people make flows. An administrator can allow it in Admin › Apps › Flows.");
    const { entries, events, catalog } = await catalogFor(context);
    const manual = /\bmanual(?:ly)?\b|\u624b\u52a8/i.test(description);
    const compact = description.replace(/\s/g, "").toLowerCase();
    const explicit = Object.entries(draftActionNames).filter(([key, label]) =>
      compact.includes("ai" + label) || compact.includes("automation.ai." + key) || (key === "ask" && /\bask ai\b/i.test(description))
    ).map(([key]) => "automation.ai." + key).filter(id => catalog.functions.has(id));
    const graph = await explore(context, catalog, description);
    // Only existing catalog identifiers influence ordering. Never put entity names, observations, aliases
    // or record payloads in a drafting prompt or automatically bind an ambiguous record.
    const preferred = new Set([...(graph?.reads ?? []), ...(graph?.events ?? [])]);
    if (graph?.entities.length || graph?.types.some(type => type.startsWith("org."))) preferred.add(knowledgeGraphCapabilities.context.id);
    for (const id of graph?.actions ?? []) if (description.includes(id)) preferred.add(id);
    const select = relevant(description + " " + explicit.join(" "), preferred);
    const listed = {
      events: manual ? [] : select(events, (event, rank) => rank(event.type, event.description), event => ({ type: event.type, when: firstSentence(event.description), data: fieldsOf(event.data as Record<string, unknown>) }), 6, 2600),
      functions: select(entries, (entry, rank) => rank(entry.id, entry.description), (entry: CatalogEntry) => ({
        id: entry.id, does: firstSentence(entry.description), input: fieldsOf(entry.input), output: fieldsOf(entry.output as Record<string, unknown>),
        ...(entry.effect === "external" ? { reachesOutside: true } : {}), ...(entry.effect === "destructive" ? { cannotBeUndone: true } : {}),
      }), 12, 8500),
    };
    const offered = new Set(listed.functions.map(entry => entry.id));
    const guidance = [
      offered.has(knowledgeGraphCapabilities.context.id) && "- Use knowledge.graph.context with the user's short object name in query to inspect related work. Counts cover a sample only. Never infer a record ID, address, write permission or an approval from a match.",
      "- Use simple, unique ASCII lowerCamelCase identifiers for step names and references. Write the flow title and user-facing text in the language of the request. Use only declared manual values for a manual starter. Keep literal material from the request as a literal. An expression must occupy the entire field, with no surrounding text.",
      explicit.length && `The person explicitly selected these actions. Use their exact function IDs: ${explicit.join(", ")}.`,
      offered.has(aiSteps.ask.id) && '- When the person names Ask AI, use automation.ai.ask with prompt and material. Its answer is the text field.',
      offered.has("automation.decision.ask") && '- For personal approval omit approvers, set requirePerson to true, and pass the actual result as message. Never invent a person ID or an event.',
      manual && offered.has(aiSteps.ask.id) && offered.has("automation.decision.ask") &&
        'Example JSON structure for a manual AI request followed by approval. Include only requested actions and adapt the text:\n' +
        JSON.stringify({
          name: "Review summary", starter: { kind: "manual" }, steps: [
            { kind: "step", name: "prepare", function: aiSteps.ask.id, input: { prompt: "Summarize the notes.", material: "Meeting notes" } },
            { kind: "step", name: "review", function: "automation.decision.ask", input: { message: "${ $context.prepare.text }", requirePerson: true } },
          ],
        } satisfies FlowPlan),
    ].filter(Boolean).join("\n");
    const system = `${PLAN_RULES}\n${guidance}\n\nWhat this person may use, as data:\n<catalog>\n${JSON.stringify(listed)}\n</catalog>`;
    let problems: string[] = [];
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const again = problems.length ? `\n\nYour last plan could not be built:\n${problems.slice(0, 4).map((problem) => `- ${problem.slice(0, 300)}`).join("\n")}\nAnswer with a corrected plan.` : "";
      const result = await models.generate({
        use: aiUses.draft, output: modelPlan, maxOutputTokens: 4096, ...(signal ? { signal } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content: `Draft a flow for this:\n<description>\n${description}\n</description>${again}` }],
      }, context);
      let plan: unknown = result.output;
      if (plan === undefined) { try { plan = JSON.parse(result.text); } catch { plan = undefined; } }
      if (!validPlan(plan)) { problems = [`The plan does not fit its schema: ${ajv.errorsText(validPlan.errors, { dataVar: "plan" })}.`]; continue; }
      const candidate = plan as unknown as FlowPlan;
      if (explicit.length === 1 && explicit[0] === aiSteps.ask.id) keepNamedAsk(candidate);
      // Some providers encode an explicit manual starter as an event. Never discard a filter or a real event.
      if (manual && !catalog.events.has("manual") && isDeepStrictEqual(candidate.starter, { kind: "event", event: "manual" })) {
        candidate.starter = { kind: "manual" };
      }
      const built = buildPlan(candidate, catalog, context.workspace);
      if (!built.definition) { problems = built.problems; continue; }
      // The checks of every flow, as the person: the proposal says what is still to fill in before it may be turned on.
      const definition = await resolveDraftScope(registry, context, built.definition);
      const { findings } = await options.verify(context, definition);
      // Missing user input is editable. A reference to a nonexistent result needs a corrected plan.
      const invalid = findings.filter(finding => finding.severity === "error" && (finding.code === "variable_unavailable" || finding.code === "expression_invalid"));
      if (invalid.length) {
        problems = invalid.slice(0, 3).map(finding => finding.message.slice(0, 250));
        problems.push("Use lowerCamelCase ASCII identifiers like prepare for step names. For its text use exactly ${ $context.prepare.text }.");
        continue;
      }
      return { name: definition.document.title ?? candidate.name, definition, findings };
    }
    throw new WorkspaceError("precondition_failed", `No flow could be drafted from this description. ${problems[0] ?? ""}`.trim(), {
      hint: "Describe it in other words, naming the apps involved, or build it by hand from Start from scratch.", retryable: true,
    });
  }

  async function discover(context: ExecutionContext): Promise<FlowDiscover> {
    const { catalog } = await catalogFor(context);
    // A step that is listed and not ready is named with its reason, rather than as if it were not installed.
    const all = new Map((await registry.catalog({ ...context, channel: "automation" })).map((entry) => [entry.id, entry]));
    const starters = context.localization?.uiLocale === "zh-CN" ? chineseFlowTemplates : flowTemplates;
    const templates = starters.map((template): FlowTemplate => {
      const { plan, ...shown } = template;
      const built = buildPlan(plan, catalog, context.workspace);
      if (built.definition) {
        if (template.id === "meeting-report-delivery") built.definition.document.metadata = { ...built.definition.document.metadata, meetingReportDelivery: true };
        return { ...shown, definition: built.definition };
      }
      const missing = [...new Set(walkPlan(plan.steps).flatMap((step) => step.kind === "step" && !catalog.functions.has(step.function) ? [all.get(step.function)?.availability.reason ?? `${step.function} is not installed or not offered to flows here.`] : []))];
      if (plan.starter.kind === "event" && !catalog.events.has(plan.starter.event)) missing.push(`The event ${plan.starter.event} is not published here.`);
      return { ...shown, missing: missing.length ? missing : built.problems };
    });
    const review = await explore(context, catalog);
    if (review?.risks.length && catalog.functions.has("todos.item.create")) {
      const copy = context.localization?.uiLocale === "zh-CN" ? chineseStarterWords : englishStarterWords;
      const built = buildPlan({
        name: copy.reviewName, starter: { kind: "schedule", cron: "0 9 * * 1" },
        steps: [
          { kind: "step", name: "review", function: knowledgeGraphCapabilities.context.id, input: {} },
          { kind: "checkIf", when: "$context.review.sample.risks > 0",
            yes: { steps: [{ kind: "step", name: "followUp", function: "todos.item.create", input: { title: copy.reviewTask } }] },
            otherwise: { steps: [] } },
        ],
      }, catalog, context.workspace);
      if (built.definition) templates.unshift({ id: "business-review", category: "other", name: copy.reviewName, description: copy.reviewDescription,
        steps: [copy.reviewSchedule, copy.reviewCheck, copy.reviewTask], definition: built.definition });
    }
    return { templates, drafting: await drafting(context) };
  }

  const base = {
    version: 1, module: "automation", channels: ["http", "mcp", "cli"], execution: "inline", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: a flow is drafted and chosen by a person or the app acting for them, not by another flow." },
  } as const;
  const capabilities: Capability[] = [
    {
      // A model is asked, outside the workspace where the organization chose one that is.
      definition: {
        ...base, ...draftOperations.draft, openWorld: true,
        acts: [{ act: "read", resource: "automation.flow", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      },
      availability: drafting,
      run: ((input: { description: string }, context: ExecutionContext, signal?: AbortSignal) => draft(input.description, context, signal)) as Capability["run"],
    },
    {
      definition: { ...base, ...draftOperations.discover, openWorld: false, acts: [{ act: "read", resource: "automation.catalog" }] },
      run: ((_input: object, context: ExecutionContext) => discover(context)) as Capability["run"],
    },
  ];
  return { capabilities, draft, discover };
}

function walkPlan(steps: FlowPlanStep[]): FlowPlanStep[] {
  return steps.flatMap((step) => step.kind === "checkIf" ? [step, ...walkPlan(step.yes.steps), ...walkPlan(step.otherwise.steps)] : step.kind === "forEach" ? [step, ...walkPlan(step.steps)] : [step]);
}

/**
 * The flows the workspace ships to start from (FLW-010), as plans. Each is built for its reader from what they may
 * use, and is offered only where every step and its starter are there. Their words are English here; the page
 * translates the name, the description and the steps by the template's id.
 */
const starterTemplates = (copy: typeof englishStarterWords): (Omit<FlowTemplate, "definition" | "missing"> & { plan: FlowPlan })[] => [
  {
    id: "summarize", category: "ai", name: "Summarize a text into a document",
    description: "Paste a long text when you run it, and get its summary as a new document in your Drive.",
    steps: ["You start it with a text", "Summarize the text", "Create a document with the summary"],
    plan: {
      name: "Summarize a text into a document",
      starter: { kind: "manual", values: [{ name: "text", type: "string", description: copy.text, required: true }, { name: "title", type: "string", description: copy.title, required: true }] },
      steps: [
        { kind: "step", name: "summarize", function: aiSteps.summarize.id, input: { text: "${ $workflow.input.text }", length: "medium" } },
        { kind: "step", name: "createDocument", function: "office.document.create", input: { kind: "doc", name: "${ $workflow.input.title }", text: "${ $context.summarize.summary }" } },
      ],
    },
  },
  {
    id: "brief", category: "ai", name: "Write a one-page brief",
    description: "Name a topic, and a model writes a one-page brief on it as a document in your Drive.",
    steps: ["You start it with a topic", "Write the brief as a document"],
    plan: {
      name: "Write a one-page brief",
      starter: { kind: "manual", values: [{ name: "topic", type: "string", description: copy.topic, required: true }] },
      steps: [
        { kind: "step", name: "writeBrief", function: aiSteps.document.id, input: {
          name: valueOf([copy.brief, { variable: "workflow", path: ["input", "topic"] }]), instructions: copy.briefInstructions, material: "${ $workflow.input.topic }",
        } },
      ],
    },
  },
  {
    id: "research", category: "ai", name: "Research a question in the workspace",
    description: "Ask a question, and get a report with its sources from what you may read in the workspace, as a document in your Drive.",
    steps: ["You start it with a question", "Research it in the workspace's knowledge", "The report is a document with its sources"],
    plan: {
      name: "Research a question in the workspace",
      starter: { kind: "manual", values: [{ name: "question", type: "string", description: copy.question, required: true }] },
      steps: [{ kind: "step", name: "research", function: aiSteps.research.id, input: { question: "${ $workflow.input.question }" } }],
    },
  },
  {
    id: "new-file", category: "files", name: "Tell a conversation when a spreadsheet is made",
    description: "When someone makes a spreadsheet in Drive, post its name in a Chat conversation you choose.",
    steps: ["When a spreadsheet is made in Drive", "Post its name in a Chat conversation"],
    plan: {
      name: "Tell a conversation when a spreadsheet is made",
      starter: { kind: "event", event: "files.file.created", where: { kind: "sheet" } },
      steps: [{ kind: "step", name: "tell", function: "chat.message.send", input: { text: valueOf([copy.spreadsheet, { variable: "workflow", path: ["input", 0, "data", "name"] }]) } }],
    },
  },
  {
    id: "reviewed-announcement", category: "organization", name: "Review a weekly space announcement",
    description: "Give the organization’s agent a goal and choose an internal Chat space. On schedule, it drafts the announcement for its responsible employee to review before posting.",
    steps: ["Start on the weekly schedule", "Draft an announcement from your goal", "Ask the responsible employee before posting to the space"],
    plan: {
      name: "Review a weekly space announcement", starter: { kind: "schedule", cron: "0 9 * * 1" },
      steps: [
        { kind: "step", name: "draft", function: aiSteps.write.id, input: {
          instructions: copy.announcementInstructions,
          material: copy.announcement,
        } },
        { kind: "step", name: "announcement", function: "automation.announcement.review", input: { conversation: "", text: "${ $context.draft.text }" } },
      ],
    },
  },
  {
    id: "addressed-announcement", category: "organization", name: addressedGoalPlan.name,
    description: "Let employees select the organization agent in one internal Chat space. Its responsible employee reviews the response before the space receives it.",
    steps: ["An employee selects the agent in its space", "Draft a response using the addressed message", "Ask the responsible employee before posting"],
    plan: addressedGoalPlan,
  },
  {
    id: "meeting-minutes", category: "ai", name: "Draft minutes when my meeting transcript is ready",
    description: "Use the organization's selected model to draft private minutes from each new transcript you requested, with citations to that revision.",
    steps: ["Your meeting transcript is ready", "Draft private minutes from its finished revision"],
    plan: {
      name: "Draft minutes when my meeting transcript is ready",
      starter: { kind: "event", event: "transcription.transcript.ready", onlyRunnerEvents: true },
      steps: [{ kind: "step", name: "draftMinutes", function: "minutes.summary.generate",
        input: { transcript: "${ $workflow.input[0].data.transcript }", expectedRevision: "${ $workflow.input[0].data.revision }" } }],
    },
  },
  {
    id: "meeting-notes-doc", category: "files", name: "Keep a private Doc of my meeting minutes",
    description: "When your minutes finish, save their cited text in your Drive and send yourself one notification with a link to the Doc.",
    steps: ["Your private minutes are ready", "Create a personal Doc for that revision", "Notify yourself when the Doc is available"],
    plan: {
      name: "Keep a private Doc of my meeting minutes",
      starter: { kind: "event", event: "minutes.summary.ready", onlyRunnerEvents: true },
      steps: [
        { kind: "step", name: "createNotes", function: "office.minutes.create",
          input: { summary: "${ $workflow.input[0].data.summary }", expectedRevision: "${ $workflow.input[0].data.revision }" } },
        { kind: "step", name: "tellMe", function: "minutes.summary.notify",
          input: { summary: "${ $workflow.input[0].data.summary }", expectedRevision: "${ $workflow.input[0].data.revision }", document: "${ $context.createNotes.file }" } },
      ],
    },
  },
  {
    id: "meeting-action-tasks", category: "files", name: "Propose tasks from meetings I organize",
    description: "When your minutes contain new or edited actions, send pending tasks to the named employees. Unassigned actions come to you. Each employee decides whether to accept.",
    steps: ["Your meeting minutes contain action items", "Propose each action once to its owner or to you"],
    plan: { name: "Propose tasks from meetings I organize",
      starter: { kind: "event", event: "minutes.actions.available", onlyRunnerEvents: true },
      steps: [{ kind: "step", name: "propose", function: "minutes.summary.propose",
        input: { summary: "${ $workflow.input[0].data.summary }", expectedRevision: "${ $workflow.input[0].data.revision }" } }],
    },
  },
  {
    id: "org-database-sync",
    category: "organization",
    name: "Sync a published database node into a spreadsheet (service account)",
    description: "Organization template: runs under an organization service account on schedule so critical database-to-sheet syncs keep running if an employee leaves or goes on vacation.",
    steps: ["Start on a nightly schedule", "Sync published database node rows into a spreadsheet with sensitivity label and schema-drift protection"],
    plan: {
      name: "Organization database sync",
      starter: { kind: "schedule", cron: "0 2 * * *" },
      steps: [{ kind: "step", name: "syncData", function: DATA_SYNC_STEP, input: { nodeId: "", targetFileId: "" } }],
    },
  },
  {
    id: "org-api-sync",
    category: "organization",
    name: "Sync a published API node into a smart table (service account)",
    description: "Organization template: runs under an organization service account so API-to-table syncs continue uninterrupted regardless of employee leave.",
    steps: ["Start on a daily schedule", "Sync published API node rows into a smart table with freshness bar and schema-drift protection"],
    plan: {
      name: "Organization API sync",
      starter: { kind: "schedule", cron: "0 3 * * *" },
      steps: [{ kind: "step", name: "syncData", function: DATA_SYNC_STEP, input: { nodeId: "", targetFileId: "" } }],
    },
  },
  {
    id: "watch-sources-weekly",
    category: "ai",
    name: "Watch these sources weekly",
    description: "Every Monday morning, read updates from a connected search or content extraction service, summarize key changes with citations, and save the digest as a document in your Drive.",
    steps: ["Start every Monday at 09:00", "Read from your connected outside search or reading source", "Summarize the findings into a cited Drive document"],
    plan: {
      name: "Watch these sources weekly",
      starter: { kind: "schedule", cron: "0 9 * * 1" },
      steps: [
        { kind: "step", name: "fetchSources", function: "automation.connection.read", input: { connector: "", operation: "", arguments: { query: "" } } },
        { kind: "step", name: "writeDigest", function: aiSteps.document.id, input: {
          name: copy.digest,
          instructions: copy.digestInstructions,
          material: "${ $context.fetchSources.data }",
        } },
      ],
    },
  },
  ...meetingTemplates,
  ...secretaryTemplates,
];

export const flowTemplates = starterTemplates(englishStarterWords);
export const chineseFlowTemplates = starterTemplates(chineseStarterWords).map(template => ({
  ...template, plan: chineseMeetingPlans.get(template.id) ?? template.plan,
}));
