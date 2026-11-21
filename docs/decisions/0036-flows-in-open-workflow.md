# 0036 A flow is an Open Workflow document

Date: 2026-11-21. Status: accepted, by the owner's answer of that day ("if there is a standard, align with it"); the mapping is checked against the DSL's schema when F1 starts. Replaces the exchange format of [decision 0034](0034-flows.md), item 5.

## Context

Decision 0034 left the format of a flow to be checked: an own definition, exported where it could be. The owner asked whether workflows have a standard and, if so, to align with it. There are several:

- the **Open Workflow Specification**, until recently the CNCF's Serverless Workflow: a DSL in JSON or YAML, at version 1.0, with a published JSON Schema, SDKs in several languages, TypeScript among them, and tasks every runtime implements: call, do, emit, for, fork, listen, raise, run, set, switch, try and wait; workflows start on a schedule or on CloudEvents, which are what the workspace's events already are;
- **BPMN 2.0**, the OMG's XML notation for business processes, centred on drawing a diagram and on human tasks, heavier than a person's flow needs;
- **Arazzo**, the OpenAPI Initiative's description of sequences of API calls, narrower: no events, schedules or waits;
- the **Amazon States Language**, tied to one cloud.

## Decision

1. **A flow file holds an Open Workflow DSL 1.0 document.** `document` names it (the organization as namespace, its name and version); `schedule` is its starter, `on` the workspace's CloudEvents with their filters, or `cron` and `every` with the owner's zone; `do` is its steps.
2. **The workspace's steps map onto the DSL's tasks.** A capability is a `call` of a function in a catalog the workspace publishes from its registry, one function per capability and version; AI steps and the agent's step are functions of the same catalog. Check if and branches are `switch`; a loop is `for`; parallel paths are `fork`; a wait is `wait`; an approval or a callback is `listen`; retries and failure paths are `try`; a refusal is `raise` with the standard error as the DSL's error (type, status, title, detail); publishing an event is `emit`; calling another flow is `run` of a workflow. `run` of a container, a script or a shell is refused until Workspace Script has its isolated runtime (decision 0002).
3. **The agent starter is made of standard tasks**: `schedule.on` the watched events, a `call` of the agent's decision, a `switch` on its answer, and a `wait` until the time it chose within the window.
4. **What the DSL has no place for goes in its metadata**: the verified version that runs, the owner, the checks' results. Nothing about the drawing is stored; the flowchart is computed from `do`.
5. **Expressions are the DSL's runtime expressions**, jq by default, evaluated by a library whose license the rule allows, chosen when F1 starts; the `{{event.…}}` placeholders of W7's first flows are carried over.
6. **Import and export are the file itself.** A document whose calls are all functions of the workspace's catalog, or HTTP calls through connections an administrator authorized (AGF-013), can be imported and verified; any other is refused with the tasks at fault named.

## Consequences

- FLW-015 states the format; the automation design's definition is the DSL's `do` tree.
- The checks of FLW-020 begin with the DSL's JSON Schema, then the workspace's own.
- The registry publishes its capabilities as a function catalog alongside OpenAPI.
- An outside runtime of the DSL could run a flow exported from here against the workspace's API, though the workspace runs its own.
