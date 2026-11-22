import { flowDslVersion, flowFunctionName, flowOperations, type FlowDocument, type FlowTemplate, type TemplateGoal } from "@open-workspace/automation-contracts";
import { exportAs } from "@open-workspace/automation-contracts/tree";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { DocumentFlows } from "./documents.ts";

/*
 * Discover's templates (FLW-010): starting points the module ships, sorted by goal as Workspace Studio sorts its own.
 * Each is a definition like any other, made of the capabilities of the modules it names; one whose steps or starter
 * this workspace does not have is listed as unavailable, with nothing hidden. Using one makes a new flow that is
 * off, which its maker checks and turns on. The organization's own templates, published by its administrators,
 * come later.
 */

type Shipped = { id: string; name: string; description: string; goal: TemplateGoal; starter?: string; calls: string[]; definition: (fn: (id: string) => string) => FlowDocument };

const head = (name: string, title: string) => ({ dsl: flowDslVersion, namespace: "templates", name, version: "1.0.0", title });
/** A template's definition as written here: data checked like any flow's when it is used. */
const document = (value: object) => value as FlowDocument;

const shipped: Shipped[] = [
  {
    id: "notes-for-new-sheets", goal: "files", starter: "files.file.created", calls: ["office.document.create"],
    name: "Notes for every new spreadsheet", description: "When a spreadsheet is made, make a document beside it for notes about it.",
    definition: (fn) => document({
      document: head("notes-for-new-sheets", "Notes for every new spreadsheet"),
      schedule: { on: { one: { with: { type: "files.file.created", data: { kind: "sheet" } } } } },
      do: [{ makeNotes: { call: fn("office.document.create"), with: { kind: "doc", name: "${ \"Notes for \\($workflow.input[0].data.name)\" }", text: "Notes" }, export: exportAs("makeNotes") } }],
    }),
  },
  {
    id: "summarize-saved-docs", goal: "reports", starter: "files.file.saved", calls: ["office.doc.read", "automation.ai.summarize", "office.document.create"],
    name: "Summarize a document when it is saved", description: "When a document is saved, read it, summarize it and keep the summary in a new document.",
    definition: (fn) => document({
      document: head("summarize-saved-docs", "Summarize a document when it is saved"),
      schedule: { on: { one: { with: { type: "files.file.saved", data: { kind: "doc" } } } } },
      do: [
        { readDocument: { call: fn("office.doc.read"), with: { id: "${ $workflow.input[0].data.id }" }, export: exportAs("readDocument") } },
        { summarize: { call: fn("automation.ai.summarize"), with: { text: "${ $context.readDocument }", length: "short" }, export: exportAs("summarize") } },
        { keepSummary: { call: fn("office.document.create"), with: { kind: "doc", name: "Summary", text: "${ $context.summarize.summary }" }, export: exportAs("keepSummary") } },
      ],
    }),
  },
  {
    id: "review-on-request", goal: "approvals", calls: ["office.doc.read", "automation.ai.decide", "office.doc.write"],
    name: "Decide whether a document needs review", description: "Run it on a document: an AI step decides whether it needs a review, and a note is added when it does.",
    definition: (fn) => document({
      document: head("review-on-request", "Decide whether a document needs review"),
      input: { schema: { format: "json", document: { type: "object", required: ["document"], properties: { document: { type: "string", description: "The document's id." } } } } },
      do: [
        { readDocument: { call: fn("office.doc.read"), with: { id: "${ $workflow.input.document }" }, export: exportAs("readDocument") } },
        { decide: { call: fn("automation.ai.decide"), with: { question: "Does this document need a review before it is shared?", context: "${ $context.readDocument }" }, export: exportAs("decide") } },
        { checkIf: { do: [
          { checkIfCondition: { switch: [{ checkIfYes: { when: "${ $context.decide.answer == \"yes\" }", then: "checkIfYes" } }, { checkIfNo: { then: "checkIfNo" } }] } },
          { checkIfYes: { do: [{ addNote: { call: fn("office.doc.write"), with: { id: "${ $workflow.input.document }", text: "${ \"Needs review: \\($context.decide.reason)\" }" }, export: exportAs("addNote") } }], then: "exit", metadata: { label: "Needs review" } } },
          { checkIfNo: { do: [], metadata: { label: "Otherwise" } } },
        ] } },
      ],
    }),
  },
  {
    id: "sort-mail", goal: "email", starter: "mail.message.received", calls: ["automation.ai.classify", "mail.message.label"],
    name: "Sort new mail by topic", description: "When a mail arrives, classify it by topic and label it.",
    definition: (fn) => document({
      document: head("sort-mail", "Sort new mail by topic"),
      schedule: { on: { one: { with: { type: "mail.message.received" } } } },
      do: [
        { classify: { call: fn("automation.ai.classify"), with: { text: "${ $workflow.input[0].data.subject }", categories: ["Invoices", "Questions", "Other"] }, export: exportAs("classify") } },
        { label: { call: fn("mail.message.label"), with: { id: "${ $workflow.input[0].data.id }", label: "${ $context.classify.category }" }, export: exportAs("label") } },
      ],
    }),
  },
];

export function templateCapability(flows: DocumentFlows, events: Events): Capability {
  const op = flowOperations.listTemplates;
  const definition: CapabilityDefinition = {
    version: 1, module: "automation", id: op.id, kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: templates are starting points people and the apps acting for them make flows from." },
    description: "Discover's templates: ready-made flows by goal (email, files, meetings, reports, approvals, team), each with its definition and whether everything it uses is installed and on here. Make a flow from one with automation.flow.create and its definition.",
    input: op.input, output: op.output,
  };
  return {
    definition,
    async run(input, context: ExecutionContext): Promise<FlowTemplate[]> {
      const { goal } = input as { goal?: TemplateGoal };
      const functions = new Map((await flows.functions(context)).map((entry) => [entry.id, entry]));
      const declared = new Set(events.definitions().map((event) => event.type));
      return shipped.filter((template) => !goal || template.goal === goal).map((template) => {
        const available = template.calls.every((id) => functions.get(id)?.availability.state === "ready") && (!template.starter || declared.has(template.starter));
        return {
          id: template.id, name: template.name, description: template.description, goal: template.goal, available,
          definition: template.definition((id) => functions.get(id)?.name ?? flowFunctionName({ id, version: 1 })),
        };
      });
    },
  };
}
