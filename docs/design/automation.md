# Automation: flows across modules

Status: design, written on 2026-11-20. Built: W7's engine, and F1 and F2 (the Flows app, flows as files, the checks, test runs, runs that resume, AI steps, describing a flow, templates), as [modules/automation](../../modules/automation/README.md) says; durable waits, approvals, schedules and organization flows (F3) are not.

This is the detail of the architecture's [section 15](../architecture.md#15-agents-mcp-and-automation) and [section 16](../architecture.md#16-events) for automation. It answers AG-06, AG-07 and AG-08, EVT-04 and EVT-06 of the [requirements](../requirements.md), and AT-33 and AT-34. The requirements describe the engine: triggers, conditions and actions come from the capability registry. They do not describe what a person works with. For that the reference is Google Workspace Studio, which grew out of Workspace Flows.

Settled by the owner of the project on 2026-11-20: flows are the product for people; processes driven by records are not a category of their own; one language, JavaScript and TypeScript, down to the scripts; the script layer is called Workspace Script and is plain JavaScript with what the workspace gives it.

## 1. Two kinds of automation, one language

| At Google | What it is | Here | When |
| --- | --- | --- | --- |
| Workspace Studio | Flows that a person describes in words or puts together from steps, with AI steps, across applications. A visual way of arranging steps, not a programming language | **Flows**, the subject of this document | Engine W7, product P1 |
| Apps Script | Code that runs against documents and services | **Workspace Script**, the requirements' UaC: scripts in plain JavaScript or TypeScript ([section 5](#5-workspace-script)). It needs an isolated runtime first ([decision 0002](../decisions/0002-document-tools.md)); a script is then one more kind of step | After isolation exists |

Google has a third product, AppSheet Automation, for processes driven by the records of a business application. It is not a kind of its own here. A smart table contributes its record events as starters and its record operations as steps, as every module does, and a flow uses them.

**One language.** The platform, its modules, its clients and its scripts are TypeScript and JavaScript ([decision 0001](../decisions/0001-stack.md)). Univer's Facade API is JavaScript, and so is Apps Script. What that means for each layer:

| Layer | Written as |
| --- | --- |
| A flow | Data: a definition checked by the same JSON Schemas the TypeScript types come from. Nobody writes code to make a flow |
| An expression inside a flow, for a condition or for filling an input | The DSL's jq, in the subset a flow needs: reading earlier steps' outputs, comparing, arithmetic, building values and a fixed list of functions. The module has its own interpreter for it and never hands it to `eval` ([decision 0047](../decisions/0047-flows-expressions-drawing-and-checks.md)) |
| A Workspace Script | Plain JavaScript or TypeScript, not a dialect. It is given two things: Univer's Facade for what is inside a document, and a typed client for the workspace's capabilities, generated from the registry |

The same Facade code then runs in three places: in the editor in the browser, in the headless Univer on the server, which the document tools use today, and later in the isolated script runtime. It is also what Univer's skills teach an assistant to write, so a script written by an assistant and one written by a person are the same thing and run the same way.

## 2. What a flow is

A flow is a **starter** and a list of **steps**.

| Part | Is | Comes from |
| --- | --- | --- |
| Starter | What sets the flow off: an event (a file added to a folder, a record added, a comment, later a mail or a meeting), a time, a button, later a call from outside | Events and their filters in the registry (EVT-05) |
| Action step | Something a module does: make a document, write rows, move a file, post a message | A capability of kind `command` |
| Lookup step | Something a module answers: list files, read a range, find a contact | A capability of kind `query` |
| Condition | Continue, stop or branch on a value from an earlier step | The engine |
| AI step | Summarize, extract fields, classify, draft. Its output has a declared shape, so later steps can use it | The models module's `ModelService`, use `automation.step` ([design/models.md](models.md)) |
| Approval | Wait for a person's yes or no | The engine, on durable runs |
| Agent starter | The owner's Workspace Agent decides when: a condition in words, the sources it watches and a window ([section 9](#9-flows-and-the-workspace-agent)) | The Copilot module |
| Agent step | A task in words handed to the owner's agent, with the tools it may use and the shape of its answer | The Copilot module |
| Variables | Each step's output, typed by the capability's output schema, usable by the steps after it | The registry |

Steps are the same capability definitions that MCP offers as tools and the HTTP API as routes ([architecture.md, section 7](../architecture.md#7-capabilities-and-the-execution-pipeline)). A module that follows the rules appears in the step list without anyone editing a list (AG-06, CAP-03).

**A flow is a file.** Its definition is data: the starter, the steps, how each step's inputs are filled, and the capabilities and versions it needs (AG-07). It is a resource type of its own in Drive, so it has a name and a place, a history of versions, and the same permissions as any file ([permissions.md](permissions.md)): who may see it, change it, copy it. It is never code.

## 3. Making a flow

| Way | How it works |
| --- | --- |
| Describe it | The person writes what they want. A model drafts a definition from the capabilities this person can see. The server checks the draft against the registry's schemas, and the person reads the steps before turning the flow on |
| Put it together | A list of steps, each with a form made from the capability's input schema, the way Admin makes forms from configuration schemas. Values from earlier steps are picked from a list |
| Start from a template | A definition shipped by a module or saved by the organization |

The model writes a definition and runs nothing. That is the rule of [decision 0002](../decisions/0002-document-tools.md) applied here: named inputs, no code from a model on the server.

## 4. Running a flow

- **As the person who turned it on** (AG-08), with the permission they have when each step runs, not when the flow was made. Sharing a flow shares its definition and none of its owner's access: whoever turns a copy on runs it as themselves.
- **Organization flows** run as a service principal with grants of its own, set up by an administrator. Who made the flow, as whom it runs and who approved are recorded separately. Installing a flow gives an administrator no access to what it touches.
- **Every step goes through the execution pipeline**: availability, input, authorization, idempotency (the run and the step make the key), audit. A reference to a file passed from one step to the next passes no permission.
- **Loops are stopped** (EVT-06). Events carry what caused them; a starter ignores events its own run produced, repeated events are suppressed, and a flow has a limit on runs.
- **Before content reaches a model** it is filtered by the runner's permission, and the organization's policy says which models may be used (AG-05).
- **Steps that reach outside or cannot be undone** carry that in their definition (`effect: external | destructive`). Policy can require a person's confirmation before such a step when the decision came from an AI step.
- **Missing parts are states, not failures in the dark** (AG-07): a module that is switched off, a connection that is down or a permission that is gone stops the run at that step and says which, and the run can be resumed after it is fixed.

| | First (W7) | Later (P1) |
| --- | --- | --- |
| Runs | In the worker, short, from start to end | Durable: each step's state is kept, a run survives a restart, waits for an approval or a time, and checks permission again when it resumes (EVT-04) |
| Backend | The engine's own | `WorkflowBackend`, when replay and compensation are needed |

**Run history.** Each run lists its steps with what went in and out as references, how long each took and what failed. The flow's owner sees their runs. Reading a run does not show content the reader may not read.

## 5. Workspace Script

The name of the script layer, as Apps Script is Google's. A Workspace Script is ordinary JavaScript or TypeScript: no dialect and no syntax of its own, so editors, type checking and assistants work with it as they are. What makes it a Workspace Script is what it is given and where it runs.

| | |
| --- | --- |
| Given | `workspace`, the typed client for the capabilities its runner may use. For a document it opens, Univer's Facade objects, the same ones the editors use |
| Runs | In an isolated runtime and never in the server process: a process of its own, no network and no files beyond what it is given, limits on time and memory. As the person who started it, with every call going through the execution pipeline |
| Kept | As a file in Drive of its own type, with versions and the permissions of a file. Running it needs an action of its own; being able to read a script is not being able to run it |
| Started | As a step of a flow. Later from a document's menu, and as a tool for assistants, which is what [decision 0002](../decisions/0002-document-tools.md) left open |

```ts
// A sketch of the shape, not a published interface.
export default async function run({ workspace, input }) {
  const file = await workspace.drive.file.create({ kind: "sheet", name: `Report ${input.month}` });
  const book = await workspace.office.open(file.id);            // Univer's Facade workbook
  book.getActiveSheet().getRange("A1:B1").setValues([["Item", "Amount"]]);
  return { file: file.id };
}
```

A script changes a document the way an editor does: it joins the document as one more participant ([architecture.md, section 10](../architecture.md#10-documents-and-collaboration)), so nothing is written behind the collaboration state.

None of this exists before the isolated runtime does. Until then the tools with named inputs are the way in for programs.

## 6. Administration

The automation module contributes to Admin (ADM-02): who may make flows; which modules, capabilities, models and outside connections flows may use; every flow of the organization with its owner, its last run and its failures; pausing or switching off any flow. Connecting an outside service is an administrator's decision. An administrator sees that a flow exists and what it is built from, not what its runs read.

## 7. Standards for agents

What exists, and what the workspace does with it.

| For | Standard | Here |
| --- | --- | --- |
| An assistant or a program calling the workspace | Model Context Protocol (MCP), now at the Agentic AI Foundation under the Linux Foundation. The specification is revised by date | The main way in: one endpoint, tools from the capability registry ([guides/mcp.md](../guides/mcp.md)). The protocol revision supported is stated and tested (STD-02) |
| Authorizing such a caller | OAuth 2.1, as the MCP specification profiles it | Work package W9 |
| One agent handing work to another | Agent2Agent (A2A), 1.0 since 2026, at the same foundation | Not in P0. Candidates for P1: publishing a flow as an agent others can call, and calling an outside agent as a step |
| Showing an agent's run to a person: messages, tool calls, state, questions back | AG-UI, an open event-based protocol | An optional adapter of Copilot ([copilot.md](copilot.md)). Flows do not use it |
| Telling a coding agent how to work in a repository | `AGENTS.md` | In use: [AGENTS.md](../../AGENTS.md) |
| Teaching an assistant a kind of work | Skills: a folder with a `SKILL.md` | Univer's own skills teach Facade code, which the server does not run today and which Workspace Script gives a place to run. A skill for the workspace's tools comes with W9 |
| Describing the HTTP interface | OpenAPI | In use: `GET /workspace-api/openapi.json` |
| The envelope of events | CloudEvents | With W7 |
| The definition of a flow | None has won: the CNCF's Serverless Workflow, BPMN 2.0 and OpenAPI's Arazzo each cover part | The workspace's own definition, checked against the registry. Export to one of these when a customer needs to move flows |

A2A and MCP do different jobs: MCP gives an agent tools, A2A lets agents give each other tasks. A flow is close to what A2A calls an agent's skill, which is why publishing flows that way is the natural second step and not the first.

## 8. Order of work

| Step | Delivers | Passes |
| --- | --- | --- |
| W7 | Outbox, envelope, delivery; a starter from one module's event running a capability of another, from the registry, with loop control | AT-21, AT-33, AT-34 |
| F1, after W5 and W7 | The Flows app ([section 10](#10-the-flows-app)); the flow as a file with its definition and versions; the flowchart editor; the checks before turning on and test runs; running as the person; run history and Activity; the Admin list | FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12 |
| F2 | Describing a flow in words; AI steps, Decide among them; templates in Discover; running from Copilot with @ | FAT-02, FAT-07, FAT-09, FAT-10 |
| F3 | Durable runs with Temporal's semantics on the workspace's queues, approvals, schedules; organization flows with service principals | |
| F4 | Starters and steps contributed by smart tables; connections to outside services; calls from outside; publishing and calling agents over A2A | |
| WA4, after F3 and WA2 | The agent starter and the agent step; flows proposed by the agent; approvals answered by the agent by rule ([section 9](#9-flows-and-the-workspace-agent)) | WAT-14 to WAT-16 |
| Later | Workspace Script: the isolated runtime, scripts as files, script steps in flows, running a script as a tool for assistants | |

## 9. Flows and the Workspace Agent

A flow is data that runs the same way every time; an agent judges. They meet where a flow needs judgment, and nowhere else ([decision 0033](../decisions/0033-flows-and-the-agent.md), WSA-027 to WSA-029).

- **The agent starter.** The starter names a condition in words, the resources and event types to watch, and a window. The automation engine registers the watch like any event starter; when a watched event arrives, it hands the flow's owner's agent one question, does the condition hold now, with the events since it last asked. The agent answers yes with its reasons and sources, no, or "at" a time inside the window, and the engine starts the run, waits, or does nothing. No event, no question: an agent starter costs nothing while nothing it watches changes. Its runs are the owner's, with the agent named as what decided, and its decisions are in the agent's activity list.
- **The agent step.** The step's input is the task, the tools (capabilities) it may use and the output's JSON Schema. The engine hands it to the agent as a run narrowed to those tools, with a budget and a time limit, and checks the answer against the schema before the next step. Its effects follow the agent's autonomy: what reaches others waits for the person unless their rules allow it.
- **Flows the agent proposes** are definitions like any other, checked against the registry and read by the person before they are turned on. The agent never turns a flow on.
- **Approvals.** An approval addressed to a person whose rules let the agent answer it is answered by the agent, recorded as the agent's for that person; anything else waits for the person.

## 10. The Flows app

[requirements-flows.md](../requirements-flows.md) and [decision 0034](../decisions/0034-flows.md) give the app its place and its rules; this is how it is put together.

**Where.** An app in the launcher, and a panel beside Copilot's in every app's header, as Workspace Studio sits beside Gemini. Discover lists templates by goal, My flows the person's flows and those shared with them, Activity the runs.

**The definition is an Open Workflow document, and a tree** ([decision 0036](../decisions/0036-flows-in-open-workflow.md)). Its `schedule` is the starter and its `do` the sequence; a `switch`, a `for` or a `fork` holds sequences of its own. A step is a `call` of a function in the catalog the registry publishes, one per capability and version, with its inputs filled from literals, variable chips or the DSL's runtime expressions over earlier outputs; waits, approvals and callbacks are `wait` and `listen`, failure paths `try`. Nothing in the document is a position on a screen.

**The flowchart is drawn from the tree.** Sequences go top to bottom; a branch puts its sequences side by side and joins them below; a loop draws its body inside a frame. The layout is computed by the module, so it is the same for everyone and changes only when the definition does. Editing is by insertion at the + points between cards, moving by dragging to another +, and removing a card with what it holds; a step that nothing reaches or a wire that goes nowhere cannot be made.

**Checks before turning on.** On each change the client asks `automation.flow.verify`, which checks the definition against the registry (capability, version, availability for the organization), the types of every input against the outputs that feed it on every path, the owner's access for each step at that moment, the limits on loops and steps, effects that reach outside or cannot be undone with the confirmations the policy asks, and outside connections. Each finding names its card and a fix. Turning on records the verified version.

**Test runs.** A run of the draft on chosen input, step by step, where steps whose capabilities declare `preview: true` only preview and the others ask before acting.

**The engine.** Runs are on the workspace's queues (W14), as W7 built them. F3 makes them durable with Temporal's semantics: each run keeps the history of its steps; a step is an idempotent call through the pipeline with the run and step as its key, retried with backoff; waits for a time, an approval or a callback are recorded and resumed from; a failed run resumes from the step that failed once the cause is fixed, with access checked again. `WorkflowBackend` lets Temporal itself stand behind this later, as an optional service for very large deployments.

**Failures for people.** A step's error carries the standard error's code, message, detail and hint (AGF-019); the run's page turns the hint into words and a button where one helps (ask for access, reconnect, open the input), retries what is transient before calling the run failed, tells the owner once per failing flow, and pauses a flow that keeps failing.

