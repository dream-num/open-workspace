# Copilot: implementation plan

Docs and Smart Docs offer a summary, a rewrite proposal or reviewed spelling and grammar corrections for an acknowledged selection. The server gives the chosen model only that passage read. The author can replace the matching saved selection with the reviewed plain text; a changed selection or revision requires a fresh proposal.

Slides editors can request wording for the plain-text title of the active slide. The model must read the title at the saved revision. Only the author’s **Replace slide title** action writes it, subject to current edit permission and the same revision. With a text box selected, **Rewrite this text box for clarity** reads just that element. The exact proposed paragraphs appear together. **Replace selected text** applies their reviewed spans to the same element.

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

For a single native document selected in Drive, the panel offers a summary scoped to its current file ID. The server verifies the selected file kind, read operation and caller’s access, then requires a successful read before showing the model’s answer. Questions from a multi-selection use the existing document reference action. Each selected Doc or Smart Doc must be readable before the provider receives the text and before the person receives the answer.

## C1.1: Contracts and profiles

Needs: W6.

1. The contracts package; `AgentProfile` kept as configuration with organization and personal scope. Done: `contracts/`, `server/profile.ts`, Admin's forms for the organization's items and the panel's agent.md for the person's.

Proves: SAT-03 (`apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts`).

## C1.2: Context and acting

Needs: W5, W9.

1. The envelope, its checking on the server, a provider for sheets. Done: the envelope in `platform/core/src/surface.ts`, `server/context.ts`, the sheets editor's `surface`.
2. Runs, their states and records. Done: `server/runs.ts`, migration 40.

Mail supplies one readable thread reference. A summary run can read that thread; a reply run can also save a new draft against its selected message. Chat and Mail shortcuts require the selected conversation to be read before publishing an answer. Mail offers draft creation after the successful read. Both use current permissions and the normal confirmation policy. [The browser case](../../tests/mail-conversation.spec.ts) covers the two modes, an attempted read of another thread, and membership withdrawal. The explicit Mail reply asks the model for the body, saves it through the ordinary draft permission and reports success only after the provider accepts it.

Proves: SAT-02, SAT-04 (`apps/api/src/copilot.test.ts`, `tests/copilot.spec.ts`).

## C1.3: An agent and the panel

Needs: C1.2.

1. Compare runtimes against the experience table and choose one. Done: pi-agent-core ([decision 0041](../../docs/decisions/0041-agent-runtime-pi.md)), `server/providers/pi.ts`.
2. The side panel with streaming, tool calls shown, confirmation, stopping. Done: `client/`, the side panel of client-core.

Proves: SAT-01 (`apps/api/src/copilot.test.ts`), SAT-05 (`apps/api/src/agui.test.ts`).

## V2: Voice input in the composer

Needs: V1 (the shared voice input in `platform/client-core/src/voice/` and the models module's voice endpoint), C1.

1. The use `copilot.voice`, declared in the manifest, so that the voice endpoint serves the composer and an administrator chooses its model. Done: `server/index.ts`, `COPILOT_VOICE_USE` in the contracts.
2. A prompt says how it was given: `input` on `copilot.run.start` and `copilot.run.steer`, kept with the run and carried by `run.started`, `steered` and the event `copilot.run.started`. Done: `contracts/runs.ts`, `server/runs.ts`, `server/capabilities.ts`, migration 41 in `platform/database`.
3. The composer: `VoiceInput` in the panel and on the page, Send sending as typed text is sent at that moment, Stop leaving the text to review, the microphone mark on a spoken prompt. Done: `client/Conversation.tsx`, `client/store.ts`, `client/copilot.css`.

Proves: VAT-01, VAT-02 as a person sees them (`tests/copilot.spec.ts`, "voice input in the composer"); what a program does of them over HTTP and MCP on both databases (`apps/api/src/copilot.test.ts`); the run and its store (`server/runs.test.ts`, `server/testing.ts` against memory, SQLite and PostgreSQL).

## V5: Tidied transcripts and answers read aloud

Needs: V1 (the shared voice input), V2 (it in the composer), A1 (the models module), and this package's steps in [the models module](../models/PLAN.md#v5-tidying-and-reading-aloud), which come first.

1. The speech contracts: the use's name, a person's choice, an answer as audio, and `spokenText`, what a voice reads of an answer. Done: `contracts/speech.ts`.
2. The server: the use `copilot.speech` and the setting `copilot.readAloud` in the manifest; `copilot.run.speak`, `copilot.speech.get` and `copilot.speech.set`. Done: `server/speech.ts`, `server/capabilities.ts`, `server/index.ts`.
3. The composer: the words said sent to the tidying capability, the answer held as a proposal with the words as said, Undo. Done: `client/tidy.ts`, `client/Conversation.tsx`.
4. Reading aloud in the page: the button under an answer, the person's choice in the voice input's menu, the speech model or the device's voice as the workspace says, and everything that ends a reading. Done: `client/speech.ts`, `client/store.ts`, `client/Conversation.tsx`.

The package has scenarios of its own, from VOI-013 and VOI-022 of [requirements-voice-input.md](../../docs/requirements-voice-input.md) and section 7 of the [voice design](../../docs/design/voice-input.md#7-copilot). V5-01 to V5-03, V5-05 and V5-06 are the models module's and are in [its plan](../models/PLAN.md#v5-tidying-and-reading-aloud); Copilot's are:

| Id | Scenario | Requirements | Held by |
| --- | --- | --- | --- |
| V5-04 | With tidying on, what was said waits in the composer tidied, with the words as said beside it; Undo brings them back; nothing is sent until Send, and what is sent is marked as spoken; the model saw the words said and nothing typed around them. A transcript the model left as it was, or an answer with words that were not said, goes as it would without tidying | VOI-013, VOI-002, VOI-020 | `client/tidy.test.ts`; `tests/copilot.spec.ts`, "tidied transcripts and answers read aloud (V5)", written and not run |
| V5-07 | Only the answer's text reaches the voice, without Markdown's marks and code: no call Copilot made, nothing a call gave back, no prompt; another person's run is not found; a run still working, or without text, is refused and no model is called | VOI-022, VOI-011 | `contracts/speech.test.ts`, `server/speech.test.ts`; `apps/api/src/copilot-speech.test.ts` over HTTP and MCP on SQLite and PostgreSQL |
| V5-08 | Reading each new answer is off until a person turns it on for themselves, over HTTP and MCP; one person's choice is theirs alone; an organization's lock holds | VOI-022, VOI-040 | `server/speech.test.ts`; `apps/api/src/copilot-speech.test.ts` on both databases |
| V5-09 | Without a speech model the device's own voice reads an answer when its person asks: the answer's text alone, by a voice that stays on the device, with nothing sent to the server; nothing is read unasked; reading stops on the stop control, on typing, on a new prompt and on leaving. A device whose only voice is its maker's service, or an organization that turned engines on the device off, reads nothing, and the button says why | VOI-022, VOI-007, VOI-010 | `tests/copilot.spec.ts`, written and not run |
| V5-10 | With a speech model the answer is read by it, its text alone, with the organization's voice; a person who chose to have answers read hears each new one as it arrives, until they turn that off | VOI-022, VOI-040 | `tests/copilot.spec.ts`, written and not run |

## WA1: The agent's identity

Needs: C1, W4, W5, W6, W16. Decisions [0032](../../docs/decisions/0032-workspace-agent.md), [0042](../../docs/decisions/0042-agent-permissions.md), [0043](../../docs/decisions/0043-agent-faces-and-names.md), [0060](../../docs/decisions/0060-the-agents-face-can-be-adjusted.md), [0061](../../docs/decisions/0061-the-agents-face-is-an-open-bot-avatar.md).

1. The contracts: what an agent is, its names by language, personas, shapes and palette, its first face from its id, its rules and their explanation. Done: `contracts/agent.ts`; `Actor.agent` in `platform/core/src/context.ts`; `AGENT_ACCOUNTS` and `AgentLimits` in `platform/server-core/src/agents.ts`.
2. The account: the principal kind `agent` bound to its member, in `modules/identity` (`server/agents.ts`); the store of agents and their notes, migration 179 on both databases. Done.
3. The access: the authorization service decides the agent's calls as its person's and cuts them to its app rules (`modules/authorization`). Done.
4. The agent and its rules: `server/workspace-agent.ts`, `server/policy.ts`, `server/agent-capabilities.ts`; the gate of `server/runs.ts` reads the rules before every call. Done.
5. The page: the agent in the panel and on the page, its settings, rules and memory, Admin › Apps › Workspace Agent. Done.
6. The face by `open-bot-avatar` 0.4.0 (MIT, on the public registry): the dependency in the root `package.json`, pinned, with its license in `docs/licenses.md`, by the owner's leave; the body of `AgentFaceView` is the package's living face and its still twin, loaded apart from the first script (`client/face.tsx`, `client/face-still.ts`, `client/face-live.ts`); the still SVG drawn on the server (`server/face.ts`, `copilot.agent.face`); `validateAvatar` run on every definition before a face is kept or drawn (`contracts/shapes.ts`); the gallery's sixteen shapes with the license's notice (`contracts/gallery.ts`, from the repository at commit 323ce6a, the release of 0.4.0); the package's eleven colors in `agentPalette`; kept stills of every shape and state (`server/face-stills.json`). Done.
7. Keep one write-once menu PNG per saved appearance in the deployment's blob store. Exercise cold reads, eviction, concurrent saves, storage failures and offline moves in `server/face-image.test.ts`, `apps/api/src/workspace-agent.test.ts` and `scripts/storage-move.test.mjs`. Done.

| Id | Scenario | Held by |
| --- | --- | --- |
| WAT-01 | An agent offered with a name, a persona and a face; renamed Mochi, another shape, color and eyes' color, a draw at random and a reset, no upload; Copilot answers as Mochi; the face's state follows the run; still with reduced motion; Bob's agent has a face of its own | `apps/api/src/workspace-agent.test.ts` (with the still SVG over HTTP and MCP), `server/face.test.ts`; `tests/workspace-agent.spec.ts`, written and not run, which looks for the living face's canvas and the still SVG with less motion |
| WAT-05 | The organization fixed at Suggest: the person's choice overridden with the reason, every change proposed | `apps/api/src/workspace-agent.test.ts`, `server/policy.test.ts`; `tests/workspace-agent.spec.ts` |
| WAT-09 | The person removed: the agent suspended at once, its questions lapse | `apps/api/src/workspace-agent.test.ts`; `modules/authorization/server/service.test.ts` |
| WAT-22, WAT-25 | Deployment, organization and groups, the strictest winning, each rule with its level and lock; a group's administrator within the organization's locks | `apps/api/src/workspace-agent.test.ts`, `server/policy.test.ts`, and `apps/api/src/group-policy.test.ts` (W16) |
| WAT-23 | The person's own rule at once; what the deployment forbids not offered, with the reason | `apps/api/src/workspace-agent.test.ts`, `server/policy.test.ts`; `tests/workspace-agent.spec.ts` |
| WAT-24 | A rule changed during a run holds for its next call; the run goes on; the run and the audit name the rule and the level | `apps/api/src/workspace-agent.test.ts`; `modules/authorization/server/service.test.ts` |
| WAT-26 | A name from each person's language's list, never a member's; a face of its own | `apps/api/src/workspace-agent.test.ts` |
| WAT-27 | `copilot.policy.explain` over MCP for `mail.message.send`: ask first, with the level and the setting | `apps/api/src/workspace-agent.test.ts` |

Left for WA2: the activity list, which will show what the gate refused with its rule (today the run's steps and the audit do), proposals that outlive a run, the stop, the budget and proactive runs, which read `copilot.agentProactive`.

## FR3: First-hour help

SET-022 / SUT-08. Following an invited member's first actual entry into a shared document or Chat space, the inviter's opted-in agent may propose a to-do related to that colleague and linked to the shared place. It asks before creating anything and rechecks both people's access when the request is approved. Duplicate arrivals identify the same request. This invitation has its own receipt and does not consume the person's first-hour offer.

SET-024 / SUT-09. During the first hour after a person's agent is created, the first eligible personal Drive upload can prompt one offer to star that exact file. The person must have opted in before the upload. Their active membership, effective rules, model availability, budget and current working time allow the offer. A configured business calendar includes its holidays and exceptions. Drive supplies only the acting person's visible file metadata. The uploaded bytes never reach a model.

The offer appears in Requests and its source in My agents. Approval uses the ordinary Drive operation and the original confirmation. Changes to ownership, placement or authorization can stop it. Declining makes no file and changes no star. The task remembers its published request across worker interruption and does not renew the offer after the hour ends. A person with no eligible upload, no personal opt-in or no available autonomous model receives no upload proposal. After opt-in, if an upload has not claimed the offer, the agent can propose a private Office note explaining where to review and undo its work. The same per-agent reservation covers both sources.

Coverage: `server/work.test.ts` checks time, consent and recovery around request publication. `apps/api/src/agent-work.test.ts` checks the HTTP and MCP views on SQLite and PostgreSQL, concurrent uploads, approval, decline and transfer. `tests/first-hour.spec.ts` follows a real browser upload and its proposal.

## WA2: Proactive runs

`server/flows.test.ts` covers the optional business review routine, duplicate prevention, assignment, stale work and ambiguous evidence. `server/work.test.ts` checks that the sorter can flag a blocker without generating a task and that only independent actions reach the next model call. `tests/agent-flows.spec.ts` covers the compact proposal, live evidence and inactive save. `apps/api/src/agent-flows.test.ts` exercises a queued wake, a private proposal, approval and an inactive flow on both databases.

Organization-wide recurring checks default to ten minutes. A calendar interval, working-time adjustments and stale-queue suppression are exercised in the WA2 work tests.

WSA-001, WSA-011, WSA-040 and VOI-023. The employee's personal Chat session receives proactive messages. Private calling defaults off. Only an employee-selected callback time or the rule for a pending proposal can ring. The server checks the employee's current preferences again when the worker delivers and when the employee answers. Accepting a call leaves the underlying approval pending. Removing the session erases its messages, and a retried worker cannot restore a cleared callback. `server/work.test.ts`, `apps/api/src/agent-work.test.ts` and `apps/api/src/live.test.ts` cover the worker, SQLite and PostgreSQL, and owner-only live delivery.

Needs: WA1, W14, A2, A6, K2, G4. Decisions [0032](../../docs/decisions/0032-workspace-agent.md), [0033](../../docs/decisions/0033-flows-and-the-agent.md).

1. The contracts: the agent's status, proposals, activity and failures, the uses `copilot.autonomous` and `copilot.triage`, the step `proposed`. Done: `contracts/proactive.ts`.
2. The store: work, what changed, proposals, activity and failures, migration 184 on both databases, held by the contract tests. Done.
3. The engine: wakes as tasks on `copilot.agents`, spread inside working hours asked of the calendar, bursts of events in one wake, rules before the fast model before the main one, the daily budget, failures once per cause, routines paused and resumed, the stop. Done: `server/work.ts`, `server/hours.ts`.
4. Background runs through the same gate, with proposals for what the rules ask first and a note of each act. Done: `server/runs.ts`. The list of those acts and their undo moved to My agents with AP4 (below).
5. Capabilities and events over HTTP, MCP, the command line and flows. Done: `server/work-capabilities.ts`.
6. The page: the Agent entry and page, the background work above the conversation. Done, not compared with Workspace Studio (docs/ui/copilot.md).
7. The load test of WSA-054. Written: `tests/perf/agents-load.mts`, run at 40 agents in the batch that built it, not at 1,000.

| Id | Scenario | Held by |
| --- | --- | --- |
| WAT-02 | A background run and a conversation at once, both acting; the conversation shows the background work | `server/work.test.ts`; `tests/agent.spec.ts`, written and not run |
| WAT-10 | Stop during a send: ended within five seconds, the next part never sent, held until resumed | `server/work.test.ts`; `apps/api/src/agent-work.test.ts`; `tests/agent.spec.ts` |
| WAT-11 | Thirty wakes with nothing new: no model call | `server/work.test.ts`; `apps/api/src/agent-work.test.ts` |
| WAT-12 | Proposals listed and accepted over MCP with the person's token: the same list, the acceptance the person's | `apps/api/src/agent-work.test.ts`, `server/work.test.ts`; `tests/agent.spec.ts` |
| WAT-13 | A calendar block and a to-do undone; the list shows them undone | In My agents since AP4: `apps/api/src/agent-work.test.ts` (an event, a folder, a document and a to-do, undone with `identity.activity.undo`); `server/work.test.ts` for what the agent notes; `tests/agent.spec.ts` |
| WAT-18 | The load: conversations as fast, background caught up within the hour, no agent past its budget | `tests/perf/agents-load.mts`; the budget in `server/work.test.ts` |
| WAT-19 | The Agent entry while proactive mode is on, its page, gone when off | `tests/agent.spec.ts`, written and not run; its status in `apps/api/src/agent-work.test.ts` |
| WAT-20 | A routine losing access: one failure with a button, paused after five, resumed with access | `server/work.test.ts`, with a routine of the test's: the routines are WA3's |
| WAT-21 | The model connection down: retried with backoff, one notice, nothing lost | `server/work.test.ts` |

The first WA3 routine uses the employee's local date, Calendar working hours and private Chat. A durable delivery task per employee, to-do and due date rechecks completion, ownership, deadline and proactive settings. Concurrent wakes and a cleared conversation share the same delivery key. The worker, both databases and the desktop link are covered by [the work tests](server/work.test.ts), [the API scenario](../../apps/api/src/agent-work.test.ts) and [the browser scenario](../../tests/agent-due-reminder.spec.ts).

Personal Chat highlights use the native notification recipient and the current message revision. Each employee chooses direct messages, personal mentions and followed replies, and a digest interval. The private conversation rereads Chat after replies, edits, removals and membership changes. A dismissed receipt stays dismissed after event replay. A snoozed receipt is rechecked in working hours. The employee can create a private task or a populated editable Doc, Sheet or presentation using the exact current message revisions. [Queue scenarios](server/work.test.ts) and [SQLite and PostgreSQL acceptance](../../apps/api/src/agent-flows.test.ts).

## AP4: Feeding My agents

Needs: AP1. [Decision 0069](../../docs/decisions/0069-agent-delegation-and-confirmations.md), item 7; AGP-040, AGP-042.

- [x] `INSIDE_AGENT_FEED`: the agent's work, the rules in effect and its notes, for identity's page (`server/feed.ts`).
- [x] A note names the request id and the chain of the call it is about, so that it joins the audit's record of it.
- [x] `copilot.activity.list`, `copilot.activity.undo` and `copilot.activity.undone` removed; the Agent page links to the agent's activity in My agents.
- [x] A paused agent makes no call; what was undone in My agents leaves "Made by your agent".

## WA3 meeting preparation

A private Chat highlight can open the same task for a Calendar work block or put an editable suggestion in the original Chat composer. The employee sends the reply. A colleague's request for a private document appears only in the owner's private conversation. [Personal requests on both databases](../../apps/api/src/agent-flows.test.ts)

Employees can confirm a daily direct report for one colleague, source, local time and expiry. Calendar working-day delivery follows the employee's calendar. My agents records the rule version behind the delivery. [Daily reports](../../apps/api/src/personal-daily-report.test.ts)

A shared meeting has one set of minutes. Each secretary reads it with its own employee's access. Personal rules can confirm eligible action items. The organizer reviews the attending employees and the exact text before distributing decisions and actions. [Personal task rules](../../apps/api/src/personal-task-rules.test.ts) · [Attendee distribution](../../apps/api/src/meeting-distribution.test.ts)

WAT-07 uses an employee's own Calendar attendance, working hours and current agent permissions. The worker keeps a private receipt for each occurrence and its actual start. A rescheduled occurrence receives a fresh source-linked Smart Doc. [HTTP, MCP and both SQL engines](../../apps/api/src/meeting-prep.test.ts) cover source access and rescheduling. [The browser scenario](../../tests/meeting-prep.spec.ts) opens the private document from Calendar.

## WA4: The agent and flows

Needs: WA2, F3. Decision [0033](../../docs/decisions/0033-flows-and-the-agent.md). With `modules/automation` (its PLAN.md, WA4).

1. The contracts: the step `copilot.agent.step`, the approval rule, the routine of repeated work, the outcome `decided`, an activity's sources, a flow as a source. Done: `contracts/proactive.ts`
2. Background runs narrowed to tools, asked for an answer of a shape, with a turn and a time limit. Done: `server/runs.ts`
3. `FLOW_AGENTS` (deciding when a flow runs), the agent step, proposing flows for repeated work, approvals by rule, `copilot.approvals.get` and `.set`. Done: `server/flows.ts`, `server/flows.test.ts`
4. The page: decisions with their sources and the flow, work in a flow, the approval rule on the Agent page. Done, not compared with Workspace Studio (docs/ui/copilot.md)

| Id | Scenario | Held by |
| --- | --- | --- |
| WAT-14 | A flow on the agent's judgment: asked only when the contract or its thread changes; once both hold, proposed under For me; reasons and sources in the activity list | `server/flows.test.ts`, `modules/automation/server/judgment.test.ts`, `apps/api/src/agent-flows.test.ts`; `tests/agent-flows.spec.ts`, written and not run |
| WAT-15 | A step's title and three points reach the next step; only the tools the step named | `server/flows.test.ts`, `apps/api/src/agent-flows.test.ts`; `tests/agent-flows.spec.ts` for the step in the editor |
| WAT-16 | The same post three Fridays running: a flow proposed, saved off, nothing run | `server/flows.test.ts`, `apps/api/src/agent-flows.test.ts` |

## WA6: Skills a person writes

Needs: WA1, F2. Requirements: WSA-006; FLW-016 where it names skills; AGF-018 for the form.

1. The contracts: the skill, its SKILL.md form, the capabilities' and events' names, how a prompt names a skill with @ (`platform/core/src/skills.ts`); the port a flow's step applies skills by (`SKILLS`, `platform/server-core/src/skills.ts`). Done.
2. The design: where a skill is kept, how a run chooses skills and how many. Done: DESIGN.md, "Skills" and Open.
3. The store: skills, each person's state, a run's skills; migration 192 on both databases, held by the repository contract. Done.
4. The server: `server/skills.ts`, `server/skill-templates.ts`, `server/skill-capabilities.ts`; skills loaded in a conversation's run (`server/runs.ts`, `server/prompt.ts`); the Ask step in `modules/automation/server/ai.ts`. Done.
5. The page: the Skills tab, @ in the composer, the skills under an answer, a skill opened from Drive, Admin › Apps › Skills, and the skills of an Ask step in the Flows editor. Done, not compared with Workspace Studio (docs/ui/copilot.md, "Skills").

| Id | Scenario | Held by |
| --- | --- | --- |
| WAT-29 | A skill described to the agent, drafted, named and made off; turned on, @ and its name applies it and the answer names it; turned off, @ no longer offers it | `apps/api/src/skills.test.ts` over HTTP and MCP on both databases; `tests/skills.spec.ts` in Chrome |
| WSA-006, AGF-033 | A skill and two projects selected in the same @ menu retain their distinct identities through editing and reopening. Revoking access hides the scoped answer. | `tests/project-context.spec.ts` in Chrome |
| WAT-30 | Shared with Bob, who has a copy that is off; "Brand voice" published and offered to everyone; a skill that says to send outside the company: the agent's rules hold as without it and the refusal names the rule; people's own skills switched off | `apps/api/src/skills.test.ts`; `tests/skills.spec.ts` for publishing and unpublishing in Chrome. Mail is not built: the rule is held on the fixture's capability that leaves the workspace (`copilot.agentExternalActions`), and `copilot.policy.explain` for `mail.message.send` |
| FAT-14 | A skill chosen in an Ask step; the run's answer follows it and names it; off, the checks before turning on name the step | `apps/api/src/skills.test.ts`, `modules/automation/server/ai.test.ts`; `tests/skills.spec.ts` in Chrome |

Left: skills in the agent's work on its own (WA2's background runs); a fast model choosing which skills fit; an administrator switching off one person's skill. All under Open in the design.

## G8: Time and language in Copilot's context

Needs: G3, G4, C1. Requirements: GLB-051, GLB-052.

1. The contracts: the frame a task reads time in, the expressions it found and their typed values, what a task names for itself (`contracts/time.ts`; `time` on a run, `timeZone`, `firstDayOfWeek`, `businessCalendar` and `language` on `StartRun`). Done.
2. Reading times: English and Chinese expressions worked out under the frame, both readings kept where people read a phrase two ways, working days only with a named business calendar (`server/time.ts`). Done.
3. A run: the frame fixed when it starts and kept (migration 206), the model given it with the values and the target document's own settings, the reply's language by the task first; a call that changes something refused while a time is ambiguous; what the person says settles it (`server/runs.ts`, `server/prompt.ts`). Done.
4. For programs: `copilot.time.resolve`, and the frame in `copilot.context.resolve`. Done.
5. The page: under each prompt, the zone and week rule a turn read its times in, each value, and the readings to choose from. Done, written and not run in the browser; not compared with Gemini, which shows no such thing.

| Id | Scenario | Held by |
| --- | --- | --- |
| GAT-28 | Copilot interprets "next Monday", outside MCP starts a task, the task resumes later: zone, week rule and target explicit; ambiguities clarified; an old context never replaces current permissions | `server/time.test.ts`, `server/runs.test.ts`; `apps/api/src/copilot-time.test.ts` over HTTP and MCP on both databases; `tests/copilot.spec.ts`, written and not run |

Left for G10: the support matrix's line for Copilot's languages of time, and more languages than English and Chinese.

## FR2: Meeting the administrator's agent

- [x] Show the current identity and face in the set-up when Copilot is installed. Keep it through the checklist capability or leave the step for later. Exercise both database adapters, HTTP, MCP, the CLI and the browser.
- [x] Reuse the shape, body and eyes controls from My agent in the setup step. Preview a change, draw a face at random, reset, discard or keep it. A stale save reloads the current identity.
- [x] Introduce the agent in three model-backed exchanges. The person can skip, ask for another name or character, and confirm a versioned proposal.
- [x] Offer personal proactive mode, skill templates and versioned organization limits. `tests/setup-preferences.spec.ts` covers skipping, retry after a lost response, a higher-level restriction and a stale change.
- [x] Offer the optional set-up conversation with organization settings and a confirmation for each proposed change. SUT-07 runs through the API on both databases and in Chrome in `tests/setup-conversation.spec.ts`.

## X9: Sources for private questions

The panel, full page and private Chat share the per-question picker for connected accounts and workspace source types. Private voice messages use the same choices. AGT-27 and AGT-28 cover a CRM record, readable minutes, changed authorization and historical redisplay on both supported databases. The client reuses the Connections settings contribution inside the conversation.

## AX2: A run that answers in public

Needs: AX2 of `modules/authorization` (the audience service) and of `modules/knowledge` (answers for a place).

- [x] `BackgroundTask.shared` in `server/runs.ts`: the turn as data, the role's acts only where the turn instructs, the gate's refusal of what was not offered, the audience's sources as the one reading tool, the check before the answer is handed on, the fixed prompt line and the activity's source (`server/shared-place.ts`).

Proves: HAT-08, and AGH-011 and AGH-012 for a run (`server/shared-place.test.ts`). MA3 and CA2 start such runs from a call's loop and a space's mention and prove them end to end.

## Every step

- [x] COP-08, COP-11, WSA-025. [Browser coverage](../../tests/agent-secretary.spec.ts) checks illustrated answers, visual data, local form entry, inert examples and opening a sanitized page as a private Sites draft.

- [x] PND-BP-AT-01. Inspect a direct edit, then inspect an unmerged change from the same secretary. [Browser coverage](../../tests/agent-review.spec.ts) verifies attribution after another edit.

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP6.2b Tools mentioned in Chat

Copilot provides `AGENT_RUNS` for an author's Chat mention and for AP8's own-tools request. The provider checks model availability before a new run, binds a retry to the existing run, and reports the live question or terminal result. It keeps the sources of a connector answer with the run so that a retry makes the same disclosure decision under the reader's current access. A Chat mention also checks the author's access to the source before disclosing its run or acting on an approval.

`apps/api/src/mentioned-tool.test.ts` exercises real Automation tasks and Copilot runs over HTTP and MCP on SQLite and PostgreSQL (AGP-AT-08). `server/mention-runs.test.ts` checks which connection supplied tool data, a prompt-only answer and an incomplete report. The API suite checks that a second member sees the waiting state while the question and personal result stay private. Automation owns parking the task on a question, reattaching after the answer and deciding which readers may see the result. AP3's confirmations (AGP-031) own approval delivery across processes.

- [x] Propose, discard, insert and refresh one reviewed main-body summary in a native Doc or Smart Doc (COP-03, COP-09). [Desktop scenario](../../tests/doc-inline-summary.spec.ts)

## AP2.1 One decision for every way in

The policy provider supplies the deciding rule and level for the registry. Runs and proposals use that decision. A confirmed inside-agent call carries the fingerprint of the input the person approved.

For an outside app reading or changing its person's existing agent, Copilot looks up the stored agent id before admission. The same lookup covers status and stopping or resuming that agent. An item for one agent cannot authorize stopping every agent in the organization.

- [x] Check a delegated profile change on the stored agent and verify the rename without an audience grant (WAT-26).

The two Sheets reading shortcuts limit the configured model to the active tab or selected A1 range. Workbook inventory and write tools stay outside these calls.

The [weekly report and mail routines](server/secretary.ts) run at the times their owner sets in Flows, within Calendar working hours. A weekly report is a private, editable Doc. It lists completed tasks and approved requests first, followed by open tasks. Updated documents, meetings, minutes and replies supply context. The assistant checks source dates and separates verified outcomes from activity in weekly and monthly drafts. A mail follow-up keeps a quotation from the latest delivered message, proposes a pending task, and opens the native thread. Employees edit a reply before asking for an exact-recipient approval. The [two-database scenario](../../apps/api/src/secretary-routines.test.ts) covers concurrent schedules, declined tasks, an already answered email and a single delivery. The [desktop scenario](../../tests/agent-secretary.spec.ts) covers the source, report, draft and approval links.

- [x] Summarize the unread timeline and followed thread replies of one selected Chat Home conversation. Chat supplies the reader's unread subset to the existing bounded summary flow.

- [x] Read one selected Chat timeline and its accessible native Docs and Smart Docs attachments for a combined summary, preserving read markers. The API tests change access and remove an attached message while the model is responding.

The Docs panel's Sources control includes other readable Docs and Smart Docs files in a question (COP-03, COP-09). The selected documents are read through the ordinary Office capability, and access to every source is checked again before the answer. The HTTP, MCP and desktop cases are in [copilot.test.ts](../../apps/api/src/copilot.test.ts) and [copilot.spec.ts](../../tests/copilot.spec.ts).

## MA3: Live call hosting loop

- [x] Pure turn-taking rules, wake-name matching (`@open-workspace/core/wake-name`), and speaking-share tracking (`server/call-turn.ts`, [`server/call-turn.test.ts`](server/call-turn.test.ts)).
- [x] Call hosting loop (`server/call-loop.ts`) registered on `CALL_VOICE_SESSIONS`, `BackgroundTask.use` and `systemExtra` (`server/runs.ts`), model uses `copilot.callHost` and `copilot.callTurn`, AI feature `copilot.callHosting`, and settings `copilot.callTurnPauseMs`, `copilot.callBargeInMs` and `copilot.callSpeakingShare` documented in `skills/admin-copilot/SKILL.md`. Verified in [`meet-agent-speech.test.ts`](../../apps/api/src/meet-agent-speech.test.ts) on SQLite and PostgreSQL and [`call-agent-latency.mts`](../../tests/perf/call-agent-latency.mts).

## MA5: Agenda-driven hosting loop

- [x] Wired `watchPrompts` in `server/call-loop.ts` to consume `CALL_VOICE_SESSIONS.prompts()`, enrich `systemExtra` from `meet.agenda.get`, and track off-topic discussion via `isUtteranceOffTopic`. Verified on SQLite and PostgreSQL over HTTP and MCP in [`meet-agenda.test.ts`](../../apps/api/src/meet-agenda.test.ts).

## MA6: Grounded meeting Q&A and call-loop citations

- [x] `CALL_AGENT_ANSWERS` provider (`server/call-answers.ts`, [`server/call-answers.test.ts`](server/call-answers.test.ts)): grounded public and pair-checked private answers combining Knowledge (`AUDIENCE_ANSWERS`), meeting-attached Drive files and call speech/messages, rejecting ungrounded model replies and catching mid-answer audience changes.
- [x] Call-loop citation attachment (`server/call-loop.ts`, `server/shared-place.ts`, `server/runs.ts`) publishing structured citations with `meet.agent.say`. Verified end to end on SQLite and PostgreSQL in [`meet-agent-answers.test.ts`](../../apps/api/src/meet-agent-answers.test.ts).
