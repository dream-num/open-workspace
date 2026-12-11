# 0034 Flows: an app after Workspace Studio, a flowchart drawn from a verified definition, a durable engine of the workspace's own with Temporal's semantics

Date: 2026-11-21. Status: accepted for the direction, by the owner's statement of that day; libraries are proposed and checked when F1 starts. The exchange format of item 5 is replaced by [decision 0036](0036-flows-in-open-workflow.md): a flow is an Open Workflow document.

## Context

The owner found no menu entry and no design for the workspace's automation, and asked for one that follows Google, shows a flow as a flowchart, is a verified process underneath, and takes the most widely used workflow engines as the reference where Google gives none ([requirements-flows.md](../requirements-flows.md)). The automation module has a server side (W7: flows from the registry, run as their owner, loop control) and no client. Google's product is Workspace Studio, formerly Workspace Flows: a starter and steps, built by describing them, from templates or by hand, with AI steps (Ask Gemini, Decide) and Check if, reached from an icon beside Gemini and at its own address, with Discover, My agents and Activity. Its editor is a vertical list of cards; it does not draw a free graph. What was not settled:

- how a flow is drawn and edited: a free canvas of nodes and wires (n8n, Node-RED), a vertical list of cards (Workspace Studio, Zapier), or a vertical flowchart with branches side by side (Power Automate);
- what "verified" means;
- which engine runs flows: the workspace's own on its database and queues, or an orchestration engine such as Temporal;
- which outside work to reuse, under decision 0019's license rule.

## Decision

1. **An app of its own, after Workspace Studio.** Flows is in the launcher and available as a quick panel from Chat (host placement updated by the owner on 2026-12-11), with Discover, My flows and Activity, and the three ways to make a flow Studio has. Its AI steps take Studio's names where they mean the same: Ask, Decide, Check if.
2. **A flowchart drawn from the definition, edited by insertion.** The owner asked for a flowchart, so the cards are drawn top to bottom with branches side by side and joining again, as Power Automate draws them; the layout is computed from the definition, which is a tree of sequences, branches and loops, so nobody places a node and everybody sees the same picture. Editing adds, moves and removes steps at the + points only. A free canvas, as n8n and Node-RED have, is not used for editing: it allows wires that go nowhere and steps nothing reaches, which is exactly what a verified flow must not have. A zoomable overview of a large flow is allowed.
3. **Verified means checked against the registry, the types and the owner's access before it is turned on**, with a test run that previews where capabilities can, and versions so that editing never changes what runs until the new version is verified (FLW-020 to FLW-022).
4. **The workspace's own durable engine, with Temporal's semantics.** Runs stay on the workspace database and the queues of W14, which a small deployment already has. Each run keeps a history of its steps; a step is an idempotent call through the pipeline, retried with backoff; timers, approvals and callbacks are waits the run resumes from; a run resumes from the step that failed, with access checked again. This is how Temporal, the most widely used engine for durable execution (MIT), works, and the engine follows it so that Temporal can later stand behind `WorkflowBackend` as an optional service for very large deployments (decision 0016), with no change to definitions.
5. **What is reused.** n8n, the most widely used workflow automation tool, is under a license that limits commercial use, so neither its code nor its packages are used; its experience of testing a flow step by step with real data is followed. A drawing library is used only under a license the rule allows; React Flow (MIT) is the candidate for panning and zooming, and the layout is the workspace's own. The exchange format follows the CNCF Serverless Workflow DSL where its tasks match ours, to be checked when F1 starts.

## Consequences

- The roadmap gets a section "Flows" with F1 to F4 as packages, replacing the bullet in Phase P1, and WA4 after F3.
- The automation module gets its client: the app, the panel, the editor, Activity; `docs/ui/references.md` keeps Workspace Studio as its reference, to be measured in the owner's account when F1 starts.
- Capabilities may declare `preview: true` for test runs; the capability definition gains the field by addition.
- Errors in runs are written for people to act on (FLW-032), with the same codes programs read (AGF-019).
