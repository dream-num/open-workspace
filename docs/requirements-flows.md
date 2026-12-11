# Open Workspace supplementary requirements: Flows

Version: 1.3
Date: 2026-12-11
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, the automation module and its interface, every module that offers starters and steps, the Workspace Agent, Admin, testing

Written in English from the owner's statement of 2026-11-21, which was in Chinese: the workspace's automation needs a place in the menu and a design of its own; it follows Google, is shown as a flowchart, and is a verified process underneath; where Google gives no reference, the most widely used workflow engines do. Google's reference is Workspace Studio, formerly Workspace Flows: flows made of a starter and steps, built by describing them to Gemini, from a template or by hand, with AI steps such as Ask Gemini and Decide and a Check if condition, reached from an icon beside Gemini in every app and at its own address, with Discover, My agents and Activity. Version 1.1, of the same day, aligns a flow's format with the open standard for workflows, as the owner asked (FLW-015). Version 1.2, of 2026-11-23, adds FLW-016 with FAT-13 to FAT-15: after Workspace Studio's steps were read one by one ([ui/flows.md](ui/flows.md#what-studio-can-do-read-on-2026-11-23)), the owner asked for three things it has and this document did not name, an AI step that applies the person's skills, an answer shaped as a list for a loop, and making a document, a presentation or a research report as a step. The choices are in [decision 0034](decisions/0034-flows.md) and [decision 0036](decisions/0036-flows-in-open-workflow.md); [design/automation.md](design/automation.md) is the design.

Version 1.3 restricts the Flows header action to Chat and keeps manual execution in the quick panel (FLW-001, FLW-002, FAT-01).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and terms

A person automates their work in **Flows**: they say what should happen, see it as a flowchart, check it, turn it on and watch it run. What they see is drawn from a definition the workspace verifies, so a flow that is on is a flow that can run.

| Term | Meaning |
| --- | --- |
| Flow | A starter and steps, kept as a file in Drive, run as its owner (AG-07, AG-08) |
| Starter | What sets a flow off: an event, a schedule, a person asking for it, or the agent's judgment (WSA-027) |
| Step | An action or a lookup of a module, an AI step, a condition, a branch, a loop, a wait, an approval, or a step handed to the agent |
| Variable | What a starter or step gives the steps after it, typed by its schema |
| Run | One execution of a flow, with each step's state |
| Verified | Checked against the registry and the owner's access before it may be turned on (FLW-020) |

## 2. Requirements

### 2.1 Where it lives

**FLW-001 P0 An app of its own and a quick panel in Chat**
Flows is an app in the launcher, with its own address, and Chat offers a monochrome header action that opens a quick panel alongside the conversation. Its pages are **Discover** (templates, by goal), **My flows** (mine and those shared with me, on or off, with their last runs) and **Activity** (runs, newest first). Flows is installed with the automation module and turned on and off per organization like any service (decision 0024).

**FLW-002 P0 Starting a flow from where one works**
A flow with a manual starter can be run from the Flows panel in Chat, from Copilot by typing @ and its name, with the values it asks for, and from a button a flow adds to a document's or a space's menu where its starter allows it.

### 2.2 Making a flow

**FLW-010 P0 Three ways to make one**
Describing it: the person writes what they want; a model drafts a definition from the capabilities they can use, and the person reads it as a flowchart before anything runs (the model writes a definition and runs nothing, decision 0002). From a template: Discover's templates, the organization's own and those modules ship. By hand: choosing the starter and adding steps.

**FLW-011 P0 Seen as a flowchart**
A flow is drawn as a flowchart from top to bottom: the starter first, each step a card with its icon, module and a one-line summary, conditions and branches side by side and joining again, loops and waits drawn as such. The layout is computed from the definition, never placed by hand, so two people see the same picture. It zooms, fits to the screen, and folds a branch away; a long flow reads as well as a short one.

**FLW-012 P0 Edited by insertion, valid by construction**
Steps are added at the + between two cards or at the end of a branch, moved by dragging to another + and removed with their card; a condition or a branch adds its paths. Nothing is drawn freehand: there is no wire to leave hanging and no step that nothing reaches. Selecting a card opens a panel with the step's form, made from its capability's input schema, where earlier steps' variables are picked as chips of the right type.

**FLW-013 P0 Steps**
- Actions and lookups: every capability served to flows, from every installed module, with no list to maintain (AG-06, CAP-03).
- AI steps through the models module: Ask (an open prompt with chosen sources: the workspace's knowledge as the owner sees it, KNO-030, or the web where allowed), Extract, Summarize, Classify and Write, each with a declared output shape; and **Decide**, which answers yes or no with its reason, for conditions that need judgment.
- **Check if**: a condition on variables, without a model.
- Branches by condition, a loop over a list with a limit, a wait for a time or an event, an approval by a person (F3), and a step handed to the owner's Workspace Agent (WSA-028).

**FLW-016 P1 Skills, lists and made documents in AI steps**
- **Skills.** The Ask step applies skills its owner chooses among those they have turned on (WSA-006); the run names the skills it used.
- **A list as the answer.** An AI step can answer with a list instead of one text: plain values, or records whose fields the person names with their types. The list is a variable of that type, so a loop takes its items one by one and a later step picks a field of the item (FLW-012).
- **Making a document.** A step has the model write a document or a presentation from instructions and earlier steps' variables. It is a new file in the owner's Drive, made through the office module's capabilities, and the step hands on its link.
- **Research.** A step has the model work on a question for as long as it takes, from the web where the organization allows it and from the workspace's knowledge as the owner sees it (KNO-030), and write a report with its sources as a document in the owner's Drive. The run waits for it as for any long step (F3), and the step hands on the report's link.

Each is a use of the models module in a feature an administrator turned on ([decision 0054](decisions/0054-ai-features-are-turned-on.md)); a step whose feature is off is not offered in the picker.

**FLW-014 P0 Starters**
An event of any module, filtered (a file added to a folder, a message in a space, a mail from someone, a form answered, a meeting ended, a to-do done); a schedule in the owner's time zone, with the policy for daylight saving time (G4); run by a person (FLW-002) or by a program (`automation.flow.run`); and, later, the agent's judgment (WSA-027) and a signed call from outside (AGF-014).

**FLW-015 P0 The format is the open standard**
A flow is an Open Workflow DSL 1.0 document (the CNCF's specification, formerly Serverless Workflow): its starter is the document's `schedule`, its steps the DSL's tasks, the workspace's capabilities functions of a catalog the workspace publishes. A flow is exported as that document and a document is imported when every call in it is one the workspace can make; what cannot be imported is named.

### 2.3 Verified before it runs

**FLW-020 P0 Checks before turning on**
A flow is turned on only when its checks pass, and the editor shows them as they are fixed: every step's capability exists, is installed and is enabled for the organization; every input is filled and of the right type, every variable it uses exists on every path to it; the owner may do each step now (or the flow's service principal for an organization's flow); branches and loops end; steps that reach outside or cannot be undone (`effect: external | destructive`) are marked, and where a decision from an AI step leads to one, the policy's confirmation is in place; outside connections are authorized (AGF-013). A failed check names the card and says how to fix it.

**FLW-021 P0 A test run**
The owner runs a flow once on chosen input, a sample event or a real one, before turning it on, and sees each step's input and output. Steps whose capabilities can preview (`preview: true` in their definition) only preview; the others ask before they act for real.

**FLW-022 P0 Versions**
Turning a flow on records the verified version that runs; editing makes a draft that does not change what runs until it is verified and turned on. Runs name the version they ran. The history of versions is the file's (DRV).

### 2.4 Running and following

**FLW-030 P0 Runs as their owner, step by step**
Runs follow [design/automation.md](design/automation.md): as the owner with the access they have at each step, each step through the execution pipeline, idempotent by run and step, loops stopped (EVT-06). Durable runs (F3) survive restarts, wait for times, approvals and callbacks, and check access again when they resume.

**FLW-031 P0 Activity**
Each run shows its flowchart with each card's state (done, skipped, waiting, failed), what went in and out as references, how long each took, and for an AI step its prompt's sources and its answer. Activity lists runs across one's flows, filtered by flow, state and time. Reading a run shows nothing the reader may not read.

**FLW-032 P0 When a run fails**
A failed step says what failed, why, and what will fix it, in words a person can act on: a permission that went (ask for it again), a module turned off, a connection down or not authorized, an input that no longer fits, a limit reached. Transient failures are retried with backoff before a run is called failed; a run stopped by something fixed later is resumed from that step, not started again. The owner is told once per failing flow, not once per run, and a flow that keeps failing is paused with the reason after a number of runs the organization sets.

### 2.5 Sharing, administration, programs

**FLW-040 P0 Shared like files**
A flow is shared as a file: someone it is shared with sees and copies its definition, and turns on their own copy, which runs as them; sharing gives none of the owner's access (AG-08). An organization's templates are published by its administrators.

**FLW-041 P0 Admin**
Admin › Apps › Flows: whether people may make flows, which modules' starters and steps they may use, outside connections (X6), limits (runs per day, steps per run, loop size, AI steps per run), the organization's flows and their service principals, and every flow that is on with its owner and its last runs, which an administrator can pause without reading what it touches.

**FLW-042 P0 Programs and agents**
Flows use the same lowercase capability ids as other modules (AGF-001). Under `automation.flow` they offer `create`, `get`, `update`, `verify`, `turnon`, `turnoff`, `run` and `delete`. Under `automation.run` they offer `list`, `get`, `resume` and `cancel`. Their changes and runs are events. An agent drafts and verifies a flow over MCP, and a person turns it on.

## 3. Non-functional requirements

| Id | Requirement |
| --- | --- |
| FLW-050 | A flow of 50 steps draws and verifies within one second; a starter's event starts its run within five seconds under normal load |
| FLW-051 | The flowchart is usable from the keyboard and read by assistive technology as an ordered list of steps with their branches |
| FLW-052 | Every text is a message; times and schedules follow G4 and G7 |
| FLW-053 | Runs use the queues of W14 with the organization's share; one organization's flows cannot hold up another's |

## 4. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| FAT-01 | From the launcher and from the Flows button in Chat | The launcher opens the Flows app. The Chat button opens Discover, My flows and Activity in a side panel and manual execution keeps the conversation open |
| FAT-02 | Ada describes "when a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000" | A flowchart appears: the mail starter, an Extract step, an Add row step, a Check if with two paths, a Chat message on one; nothing has run |
| FAT-03 | Ada removes the sheet's column the Add row step writes to, then tries to turn the flow on | The check fails on that card, saying which input no longer fits and how to fix it; the flow stays off |
| FAT-04 | Ada adds a step at the + inside the "over 1,000" path and drags another step to the end | The chart redraws; no step is left unconnected; variables that are no longer available on a path are flagged |
| FAT-05 | A test run with a real mail | Each card shows its input and output; the Chat step asks before sending for real |
| FAT-06 | The flow is on and a mail arrives; Grace's access to the sheet is irrelevant, Ada's is removed | The run fails at Add row with "Ada can no longer edit Invoices; ask for access"; once access is back, the run resumes from that step |
| FAT-07 | A Decide step "is this mail a complaint?" | Its answer and reason show in the run; the path taken follows it |
| FAT-08 | Ada shares the flow with Bob, who turns his copy on | Bob's copy runs as Bob; it reaches nothing of Ada's that Bob cannot |
| FAT-09 | In Copilot, Ada types @ and the name of a flow with a manual starter | The flow asks for its values and runs |
| FAT-10 | An agent over MCP creates and verifies a flow | It is saved off; Ada sees it in My flows and turns it on herself |
| FAT-11 | A flow fails twenty times in an hour | Ada is told once; after the organization's limit it is paused with the reason |
| FAT-12 | A 50-step flow with three branches | Drawn and verified within a second; read in order by a screen reader |
| FAT-13 | An Ask step "list the action items in this mail, each with an owner and a due date" answers as records, and a loop creates a to-do for each | The loop's steps offer the item's owner and due date as variables of their types; one to-do per item; an answer that does not fit the fields fails the step with the reason |
| FAT-14 | Ada turns on her skill "Weekly status in three bullets", chooses it in an Ask step, and later turns it off | The run's answer follows the skill and the run names it; with the skill off, the check before turning on names the step |
| FAT-15 | A flow ends with "write a one-page brief as a document" and another with a research step whose organization forbids the web | A new document in Ada's Drive with the link handed on; the research uses the workspace's knowledge only and says so in the report; with the research feature off the step is not in the picker |

## 5. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| FLW-001, FLW-041 | EXT-11, ADM-01 to ADM-03; decision 0024 |
| FLW-010 to FLW-014 | AG-06, AG-07, CAP-03; decision 0002; KNO-030; WSA-027, WSA-028 |
| FLW-015 | The Open Workflow DSL 1.0; STD (CloudEvents) |
| FLW-016 | WSA-006; KNO-030; the models module's features ([design/models.md](design/models.md), [decision 0054](decisions/0054-ai-features-are-turned-on.md)); the office module's capabilities |
| FLW-020 to FLW-022 | AG-07, AUTH-06, CAP-06; DRV for versions |
| FLW-030 to FLW-032 | AG-04, AG-08, EVT-04 to EVT-06; the queues of W14 |
| FLW-042 | AGF-001 to AGF-006 |

## 6. Open

- **Google's interface, measured.** Workspace Studio is measured in the owner's account when F1 starts, changing nothing there, and recorded in `docs/ui/`.
- **Free-form canvas.** Proposed never for editing; a zoomable overview of large flows only.
- **The expression library.** jq, as the DSL defines, by a library the license rule allows; chosen when F1 starts.
