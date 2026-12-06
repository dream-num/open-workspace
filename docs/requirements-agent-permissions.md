# Open Workspace supplementary requirements: permissions and consent for agents

Version: 1.5
Date: 2026-12-06
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: identity, authorization, every module's capabilities, Copilot and the Workspace Agent, Office, the protocols, the command line, automation, testing

Written in English from the owner's statement of 2026-11-26 on permissions for agents inside and outside the workspace, with the lead's review and the owner's answers of the same day (section 11). It extends [decision 0042](decisions/0042-agent-permissions.md) (the levels of the agent's rules), [decision 0056](decisions/0056-service-accounts-and-consent.md) (service accounts and consent) and [the requirements that make every app usable by programs and agents](requirements-agent-friendly.md). The choices it rests on are recorded in [decision 0069](decisions/0069-agent-delegation-and-confirmations.md).

Version 1.1, of the same day, adds section 12 with AGP-080 to AGP-091 and AGP-AT-07 to AGP-AT-09: the owner accepted the lead's proposal for one open way to bring outside agents and tools in, met first in the workspace's own Chat and then in outside chat platforms ([decision 0070](decisions/0070-outside-agents-and-tools-in-places.md)).

Version 1.2, of the same day, changes AGP-011: the owner answered that a person's own Workspace Agent is not granted item by item (section 11, item 17).

Version 1.3, of 2026-11-27, says in AGP-023 how the consent page's boxes start, and adds the owner's answers on trusting the command line's terminal and on those boxes (section 11, items 23 and 24).

Version 1.4, of 2026-11-28, adds the owner's answers on who sees what merging an agent's worktree would make and who may read the worktree (section 11, items 25 and 26), and on chat platforms whose statement of who spoke does not cover the message: what such a mention may do, and where its answer goes (section 11, items 27 and 28, and section 13.1).

Version 1.5, of 2026-12-06, revises section 7 (`AGP-050` to `AGP-053`) and `AGP-AT-04` per the owner's second supplementary requirements of 2026-12-06 (Part N, `BP60`): unified pending changes across Office worktrees and AP3 requests, initiation-based defaults with two narrowing configuration settings alongside the strict per-document review switch, one-click confirmation with server-computed facts, mandatory detail review for high-impact changes, provenance and prompt-injection detection, decision labels fed into learning capture, and worktree staleness, sibling re-sync and storage quota accounting.

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. The goal

The workspace has two lines of agents:

- **Inside agents** run in the workspace. A person talks to their own agent in Copilot and lets it work on its own; an organization may run an agent of its own.
- **Outside agents** run where a person or a company runs them, and act on the workspace through MCP, the command line or the HTTP API.

Both lines share one identity, one model of access to resources, one way to ask and approve, and one record. The product keeps three promises:

1. Everyday work within what was granted is done at once, without asking again.
2. A person can always see what each of their agents may do and what it did.
3. An organization and the owner of a document can require review for chosen acts or documents.

## 2. Whom an agent acts for

**AGP-001 P0 Four cases, each with its principal**

| Case | Acts for | How it gets its access |
| --- | --- | --- |
| A person's inside agent | One member of the organization | Each member has their own Workspace Agent (decision 0032). Conversations in Copilot and work on its own share this identity, each with its own rules and budget |
| The organization's inside agent | The organization | Administrators turn it on and name who is responsible for it; it acts as a service account of the organization, with the grants on shared resources its administrators give it (WA5) |
| A person's outside agent | A member who signed in and consented | OAuth's authorization code with PKCE in a browser, and the device code at a terminal (K1). One person may connect several assistants; each assistant is granted and revoked per person and per organization |
| The organization's outside agent | The organization | A company's program acts as a service account, by the client credentials grant with a secret that rotates or a registered key (K6) |

**AGP-002 P0 One acting identity per task**
Every task, and every call in it, runs under exactly one acting identity, fixed when it starts: a person through an agent, or a service account. It never changes during the task. A task refused under a person's delegation is never retried under a service account or any identity with more access. A member of a group chat never uses the access of whoever spoke before them (section 8).

**AGP-003 P0 Who did it, and through what**
Every change records the acting identity and, separately, the agent or app it came through (`delegation` in the execution context, the app in the audit record). Even in a deployment with a single person, "I changed it" and "my agent changed it for me" are told apart, and which agent.

## 3. Who decides

**AGP-010 P0 Four levels, as decision 0042 sets them**
Rules come from the deployment, the organization, a group and the person (decision 0042, items 1 and 2): a level gives defaults, sets a ceiling or locks a rule; a lower level may only narrow; the strictest rule wins. A person may narrow further: the company allows the agent to send internal mail, and a person still sets theirs to "drafts only". In a deployment of one person, that person holds both the administrator's and the member's level. The rule values are those of 0042: allowed, ask first, forbidden, by a capability's effect (`none`, `write`, `external`, `destructive`), toward whom, and per app. This document's "confirm each time" is 0042's "ask first".

**AGP-011 P0 Three checks for an outside agent acting for a person, two for the person's own**
Before a capability runs for a person's outside agent, the server answers three questions, in this order, and all three must hold:

| Check | The question | When it fails |
| --- | --- | --- |
| 1. Policy | Do the levels' rules allow this agent or app this act on this kind of data? (Does the company allow the sales team to use this assistant? May quote data go to this outside app?) | Where an exception may be asked, the request goes to the administrator the rule names; where the act is forbidden, the refusal says which rule and level |
| 2. The person's own access | May the person do this to this resource at all? (Can Xiao Wang edit this quote sheet?) | A request to whoever may grant it by the resource's own rules: its owner, a shared drive's manager (AGP-033) |
| 3. Delegation | Did the person give this agent this act on this resource, and does that grant still hold? | The person decides; the agent asks them (AGP-030) |

A person's own Workspace Agent passes the first two. It is not granted item by item: the rules of decision 0042, which its person and the levels above set, are its standing delegation, with "ask first" where a rule says so. Grants bound to acts and resources are for outside agents and apps.

**AGP-012 P0 Two checks for an organization's agent**
A service account has no person who delegates to it: its grants on resources are its delegation. For the organization's inside and outside agents, check 3 is check 2: the policy (check 1) and the service account's own grants on the resource (check 2). Those grants are given by whoever may share the resource; who may manage the service account itself is an administrator's matter (decision 0056).

**AGP-013 P0 Allowed means done at once**
When every check holds, the act runs without asking. It is asked again only when a rule says "ask first" for this act (0042, item 4), and then about this one act (AGP-031). An administrator admitting an app to the organization does not give it any person's mail, files or calendar: each person still grants their own.

## 4. A grant says who may do what to what

**AGP-020 P0 What a grant records**
A grant records at least: the organization; who granted it; the agent or app; the identity it acts for; the acts allowed; the resources they apply to and, where an act reaches people, the audience (for example: only inside the organization, only these customers); when it ends; whether each use must be confirmed; where it came from (consent page, administrator, policy); and whether and when it was revoked.

**AGP-021 P0 An act is bound to its resource**
"The sales folder may be read" and "quote sheet A may be written" are two grants. A grant to write A never extends to the folder. A person may approve several grants at once and later take back any one alone.

**AGP-022 P0 A folder's grant covers what is inside it**
A grant on a folder or a shared drive covers the files and folders inside it, including those added later, for as long as they are inside, as Drive's sharing does. A file moved out of it leaves the grant's reach at once.

**AGP-023 P0 Grants are kept by the server, not in tokens**
A token identifies the person, the app and the organization, and carries only coarse scopes (`read`, `write`, `administer`). The grants on resources are kept by the server and checked at each call. The consent page asks for them as a list of acts on resources (OAuth's Rich Authorization Requests, RFC 9396, `authorization_details`), each with a box of its own. An app's own request starts with every box empty, as Google's selection screen does ([docs/ui/sign-in.md](ui/sign-in.md)); the first consent a mention asks for (`response_type=task_consent`) starts with its boxes ticked, since its author chose them by mentioning the agent there with those files. Revoking one grant changes no token.

**AGP-024 P0 Each capability declares what it acts on**
Each capability declares in the catalog its act, the kind of resource it acts on, whom else it may reach (people, outside systems), and whether and how it can be undone. "Post a file's link in a chat" and "give the whole chat access to the file" are different capabilities, and the first never does the second. A connector to an outside Drive, mailbox or CRM also obeys what the connected account may do there, at the moment of the call.

**AGP-025 P1 The acts each module states**
Each module states its acts at the grain below, so that a grant can name them:

| Module | Acts to grant separately |
| --- | --- |
| Drive, Office | Reach a drive, folder or file; read, edit, export, share, change members, write to a worktree, merge into the main document |
| Mail | Read a given mailbox or thread, read attachments, write drafts, send as, forward; sending limited further to the organization, given customers or given recipients |
| Calendar | Free and busy of given calendars (then the answer holds only time spans), read events, create or change events, add and remove guests, send or cancel invitations |
| Chat, voice, Meet | Read conversations, reply in a thread, create rooms, add members, read voice messages, transcribe, join, host, record, send minutes |
| To-dos, contacts, the directory | Read or change given lists, assign to-dos, look up contacts, change or export contacts in bulk |
| Knowledge, Sites | Which sources to search, read passages or summaries, edit a site's draft, preview, publish to a given audience |
| Flows, connections, models | Edit a flow, run it once, turn it on to run continuously, use a given connection, send data to an outside system, call a workspace capability that costs money |
| Admin | Each administration act (apps, service accounts, policies, budgets) granted on its own |

## 5. Consent, confirmation and requests

**AGP-030 P0 Three kinds of asking, each with its own title and buttons**

| Kind | It shows | A button reads |
| --- | --- | --- |
| Grant an ability | Which agent, which account and organization, the acts, resources, audience and duration; several items each with its own box | **Allow editing the sales folder for 30 days** |
| Confirm this act | What is about to happen: recipients, attachments, guests, the audience of a publication. The approval holds for this act alone | **Send this mail to Chen Min** |
| Ask for access one does not have | Which access to which resource is missing, who will decide, the request's state, and what can be done meanwhile | **Ask the sales drive's managers for edit access** |

**AGP-031 P0 A confirmation is bound to what it confirms**
A confirmation records a fingerprint of the act as shown (recipients, attachments and their versions, guests, audience, target version) and carries an idempotency key. The act runs only if its fingerprint at the moment of running equals the confirmed one: a recipient, an attachment or a wider resource changed after approval asks again. Approving twice, an agent's retry and a task's resumption use the same key, so the act happens once.

**AGP-032 P0 Durations**
A grant is for once, for a time, or until revoked. The choices offered are once, 1 day, 7 days, 30 days, 90 days, and "until revoked" where the organization allows it; administrators set, per app or per act, the default and the longest allowed, and a person chooses within them. A request has its own expiry, 7 days by default, independent of the grant it asks for: "approve today's quote mail" may lapse tonight while "allow editing the sales folder" lasts 30 days. Each figure is a setting administrators change.

**AGP-033 P0 Who decides a request for access**
A request for access to a resource goes to whoever may grant it by the resource's rules: the file's owner; in a shared drive, its managers, any one of whom decides; when the owner has left or has not answered within the request's life, the drive's managers, and then the organization's administrators. A request for an exception to a policy goes to the administrator the rule names. Each decider sees only requests they may decide, from the page, a phone or a link in an outside chat, after signing in.

**AGP-034 P0 Programs are told what to do next**
A refusal over MCP, the command line or the HTTP API keeps the existing error codes and states the way out in `detail.resolution`:

| Situation | Code | `detail.resolution` |
| --- | --- | --- |
| Not signed in, or the token lapsed | `unauthenticated` | `sign_in` |
| The person may approve it themselves | `forbidden` | `approve_yourself` |
| The resource's owner or managers must grant it | `forbidden` | `ask_resource_owner` |
| An administrator must allow it | `forbidden` | `ask_admin` |
| A rule forbids it | `forbidden` | `forbidden_by_policy`, with the rule and its level |
| The feature is off for the organization | `not_enabled` | `not_enabled` |

Where there is a way to ask, the refusal also carries the request's id, its state and a link to the workspace page that decides it. A link is given only where there is something to do there.

**AGP-035 P0 Outside chats deliver, the workspace decides**
An outside chat tool delivers the mention and shows the answer; the workspace verifies the identity, checks the grants and does the work (section 8).

## 6. My agents: what they may do and what they did

**AGP-040 P0 One place, always there**
Each person's account menu has "My agents", listing their inside agent and every outside agent or app they connected, in each organization. It works without Copilot installed, with the agent's own work turned off, with no model configured, and in a deployment of one person. It belongs to the identity module; Copilot and the audit record feed it.

**AGP-041 P0 Permissions**
For each agent: what it may do, on which resources and toward whom, who granted it, when it ends, when it was last used, and which rules the organization locked. The person may narrow a grant, take back one item, or disconnect the agent. The inside agent may also be paused; its history stays readable.

**AGP-042 P0 Activity**
Grouped by task, in words a person reads: "Today at 10:32, OpenClaw updated customer A's quote sheet at your request. The quote is saved; the mail is not sent yet and waits for you to confirm the outside recipient." Opened, it shows:

- who started it, which agent did it, for a person or for the organization, and from where (Copilot, a routine, an outside chat, another way in);
- which capabilities it called, on which resource, version, recipients or outside system, under which grant;
- which steps succeeded, failed, were refused or wait for confirmation, why, and where the result is;
- undo for acts whose capability declares one (AGP-024); for acts that cannot be undone, such as a sent mail, their actual state.

Revoking a grant keeps the history visible under the retention policy.

**AGP-043 P0 What the record holds, and who sees it**
An outside agent's activity covers what it started in the workspace and the results the workspace can verify. A person sees the tasks done for them; the activity of an organization's service account is seen by those who manage it. The record keeps the necessary metadata; contents, attachments and links to results open only under the reader's current access; credentials never enter it.

**AGP-044 P0 One task id, one operation id, one grant id**
A person's activity and the administrators' audit share the task id, the operation id and the grant id, so that "it was sent twice" can be told apart as two tasks, one retry, or one act shown twice.

## 7. Pending changes and agent changes needing review

**AGP-050 P0 Initiation-based defaults, two narrowing settings, and the strict document setting**
Every change an agent proposes — whether to a document (an Office worktree) or to another workspace act such as sending mail, posting a chat message, changing a calendar, changing a setting, creating a flow, sharing or creating a task (an AP3 confirmation request bound to the act's fingerprint) — is represented as one **pending change** with unified actions (**confirm**, **view details**, **ask for changes**, **discard**, **later**).

Whether a document change is written directly or held in a worktree depends on who started it and three controls:

1. **Organization worktree availability:** Administrators decide whether the organization offers worktrees (`features.worktree.enabled`); in a deployment of one person, its owner does.
2. **Initiation-based policy settings** in the configuration layers (organization, department, group, person — a lower level may only make a setting stricter, never loosen `pending` to `direct`):
   - `copilot.pendingChanges.ownRequests`: `direct` (default) or `pending`. When `direct`, a person asking their own secretary in conversation or in the document writes directly to the main document, marked `"by your secretary"` in version history and WA2 activity, with one-step undo.
   - `copilot.pendingChanges.autonomous`: `pending` (default) or `direct` (effective only where the agent's rules already allow the act without asking). By default, changes started by the secretary on its own, a schedule, a routine, a flow, a mention task, another person's agent, or an outside app/agent go into a worktree and create a pending change for the document's owner (or the person the act is for).
3. **Document setting ("Agent changes need review"):** Kept as the strict per-document option for sensitive documents, off by default. The document's owner (or in a shared drive, whoever manages it) turns it on or off; edit access and an agent's grant to edit content never include changing this setting. While it is on, **every** agent change — including the person's own request to their secretary — goes into a worktree.

Worktrees apply to sheets, documents, slides, smart documents, bases and boards: every kind of document except PDF, which the Univer SDK does not branch (shown disabled with that reason).

**AGP-051 P0 Who writes where, and who reads a worktree**

| Started by / Document setting | People | Agents |
| --- | --- | --- |
| Person's own request to their own secretary, `ownRequests: direct`, document setting off | Edit the main document with edit access | Written to the main document directly, attributed `"by your secretary"` in version history and activity, with one-step undo |
| Autonomous agent (schedule, routine, flow, mention task, another person's agent, outside app/agent), `autonomous: pending` (default), document setting off | Edit the main document and may join a worktree | Written to the author's worktree as a pending change for the owner / target person (when `autonomous: direct` and agent rules allow without asking, writes directly) |
| Any agent, when document's "Agent changes need review" is on (or `ownRequests: pending`) | People with edit access keep editing the main document and may join an agent's worktree | Every change by Copilot, the agent on its own, and outside agents goes into a worktree, even an agent acting for the owner at their request |

Reading or joining an agent's worktree, its content, its room and its snapshots requires edit access to the document. Two exceptions stand: the agent that wrote it reads its own, and the document's owner, whoever manages it and the reviewers its setting names (who see what merging it would make; section 11, item 25) read the worktree they review with read access alone. Every other reader of the document sees that the worktree exists and its state, not its content, and any control that would open it is shown disabled with the reason. Another agent never reads it.

**AGP-052 P0 One-click confirm with computed facts, mandatory details for high-impact changes, provenance, labels and lifecycle**
1. **No self-merge:** One task keeps writing to the same worktree. An agent may submit a worktree or propose a pending change; an agent **never** confirms, approves or merges its own change, whatever its edit access. Merging checks the person's access and the target revision at that moment. Turning a document's strict setting off keeps existing worktrees for review: none merges automatically, and no task queued before may then write directly to the main document.
2. **One-click confirm with server-computed facts:** Every pending change shows the secretary's one-line summary alongside **facts computed deterministically by the server** (never trusted from the model): for documents, cells, paragraphs, slides and rows changed/added/removed, sheets/slides/tables deleted, sheets touched, and formulas changed; for non-document AP3 requests, recipients and whether any are outside the organization, monetary amounts, and affected people count. Confirm merges cleanly when there is no conflict; a conflict returns conflict details and opens the comparison (`client/compare.ts`) with conflicts marked. Opening the comparison ("View differences") is on demand. "Ask for changes" sends the person's note back to the agent, which continues editing in the same worktree and re-submits. Reversible confirmations offer one-step undo; acts leaving the workspace (sent mail, external chat/webhook post) display **"cannot be undone"** before confirming.
3. **Mandatory detail review for high-impact changes:** Confirming directly from a card without opening details first is refused by the server whenever the change:
   - deletes content beyond configurable thresholds (by default: any deleted sheet, slide or table, or more than 50 cells via `copilot.pendingChanges.detailDeleteCells`, or more than 10 paragraphs via `copilot.pendingChanges.detailDeleteParagraphs`);
   - reaches outside the organization;
   - touches a document carrying a BP30 sensitivity label; or
   - originated from outside content (`provenance.outsideOrg`).
4. **Provenance and prompt-injection defense:** Every pending change records its trigger (`person`, `schedule`, `routine`, `flow`, or `content` with source kind, id, label and `outsideOrg`). Proposals triggered by content rather than direct human/routine/flow instruction are marked **"suggested by content"**. Outside content can never on its own raise a P0 (capped at `<= P2`), allow card-only confirmation without opening details, or propose sending workspace data outside without decision 0042 safety-floor confirmation. Untrusted/external content is scanned on ingestion for prompt-injection patterns (hidden HTML/CSS, zero-width or Unicode bidi overrides, explicit assistant override directives); suspicious sources are flagged (audited) and blocked from triggering automated proposals until a person explicitly clears the flag (audited).
5. **Decision labels for learning:** Every pending-change outcome — confirmed after opening details/comparison (`high`), card-only confirm (`medium`, with sampled human review), edited then confirmed (`preference_pair`, `highest`), asked for changes then confirmed (`multi_turn`, `high`), discarded (`negative`, `high`), or expired (`low`) — persists the exact shown snapshot (summary, computed facts, provenance, fingerprint) in the audit record and pushes a de-identified/opt-in signal into `LEARNING_CAPTURE` (BP54, [decision 0077](decisions/0077-learning-data-never-evaluates-individuals.md)).
6. **Staleness, multiple worktrees, and storage quota:** A worktree unconfirmed after a configurable period (`office.worktree.staleResyncDays`, default 7 days) is automatically re-synced with the main document where it merges cleanly and its owner is reminded at P2; after a second period (`office.worktree.staleDiscardDays`, default 30 days) it is marked discarded with notice and an audit record while retained for review. Multiple worktrees on one document are listed together; confirming one automatically attempts re-sync on sibling worktrees and surfaces conflicts before confirming the next. Active worktree snapshot bytes count toward the document owner's BP26 storage quota (`STORAGE_QUOTA_PORT`) and appear in Admin storage totals.

**AGP-053 P0 Enforced by the server**
Initiation-based worktree routing, strict document review, the mandatory detail-review gate, prompt-injection source blocking, and the prohibition on agent self-confirmation/self-merge are enforced by the server across every way in: the HTTP API, MCP, the command line, collaborative editing, and queued tasks that write back. A browser agent driving a person's ordinary session cannot be told from the person; to preserve review boundaries, a browser agent works through a session that names its delegation. The audit record ties together who triggered and wrote the worktree or request, what facts and provenance were shown with their fingerprint, who opened details or requested changes, and who confirmed, merged, discarded or undid it.

## 8. Shared chat bots

**AGP-060 P0 Each speaker proves who they are**
When several people use one bot in an outside chat, each person links their chat account to their workspace account once, by signing in to the workspace and granting the bot (AGP-030). Each later request the bot's gateway sends carries the chat platform's signed statement of who spoke and that person's own delegation. The gateway never holds a credential that can act for anyone; a message whose speaker cannot be verified is refused with `sign_in`. A file link the bot posts in the chat opens for each reader by that reader's own access.

**AGP-061 P1 Scheduled work of the bot**
Work the bot does on a schedule for a team, such as a weekly report, runs as the organization's service account under its own grants (AGP-012), never as the last person who spoke.

## 9. At run time

**AGP-070 P0 One decision for every way in**
The server derives the organization, the acting identity, the app and the delegation from verified credentials, and runs the same checks for the HTTP API, MCP, the command line, flows, collaborative editing and tasks. Whether a tool list shows a command affects discovery, never permission. Search, summaries, exports and downloads of a task's results stay within the same grants.

**AGP-071 P0 Queued work does not keep old access**
A task keeps the reach it was allowed when it was made, and its acting identity's grants are checked again before it resumes, retries, reads a new resource, writes back or delivers a result. Revocation, expiry, a person leaving or the organization turning the app off stops the next affected step. A grant added later does not widen a task made before it.

**AGP-072 P0 No model needed**
The workspace works with no model configured: outside agents sign in, read and write files, work in sheets, ask for access and read their activity. Their models are their owners' cost. Workspace services that use a model, such as transcription or summaries, are used only when called, under their own grants and metering.

**AGP-073 P1 The inside agents' cost**
A person's conversations in Copilot, a person's agent working on its own and the organization's agent are metered apart and all count against the organization's budget (A2). With nothing new to look at, the agent working on its own calls no model. When a person's budget for work on its own is spent, that work pauses and conversations go on within their own allowance. Concurrent tasks reserve their budget before a call and settle by what was used.

## 10. Acceptance

**AGP-AT-01 A deployment of one person, no model, an outside agent makes a sheet.** The agent writes 12, 34 and a sum formula and reads back 46; the person's activity names the agent; the workspace made no model call.

**AGP-AT-02 A grant, a confirmation and a revocation.** A member grants an assistant editing the sales folder and internal mail. Editing a sheet and an internal mail are done at once. The first quote to a customer asks for confirmation by policy, and once approved is sent once, even when approved twice and retried. After the mail grant is revoked, the assistant still edits the sheet and cannot send.

**AGP-AT-03 Two people, one bot.** Two members use one bot in one chat. Each acts only by their own grants; a file link in the chat opens for each by their own access; each person's activity shows only their own tasks.

**AGP-AT-04 Pending changes and agent changes needing review.** (1) A person asking their own secretary to edit their sheet writes directly to the main sheet marked `"by your secretary"` and can undo it in one step (unless the document's "Agent changes need review" or `copilot.pendingChanges.ownRequests = pending` is on, which forces a worktree for every agent including the person's own). (2) The same edit made autonomously (on a schedule, routine, flow, mention or by an outside/service agent) goes into a worktree and creates a pending change with system-computed facts; one-click confirm merges cleanly without opening comparison, and an agent can never confirm or merge its own change. (3) High-impact changes (such as deleting a sheet, deleting >50 cells or >10 paragraphs, external reach, sensitivity-labelled documents, or outside-content triggers) require opening details before confirming; card-only confirm is refused. (4) Outside mail instructing the secretary to share a folder externally is capped at `<= P2`, marked `"suggested by content"`, requires details and safety-floor confirmation, and adversarial prompt-injection content is flagged and blocked until cleared. (5) Editing the agent's draft then confirming records a `preference_pair` (`highest`) label with the exact shown snapshot and fingerprint. (6) A worktree untouched for 7 days is re-synced and reminded; one untouched for 30 days is discarded with notice and audit; sibling worktrees re-sync on merge; and active worktree bytes count toward the owner's BP26 storage quota.

**AGP-AT-05 A request routed and kept.** An agent of a person without access to a file in a shared drive is refused with `ask_resource_owner` and a request id; a manager of the drive approves it from a phone; the agent's task resumes and the act runs once; a request not decided within its life lapses and says so.

**AGP-AT-06 Programs are told the way out.** Each situation of AGP-034 answers its code and resolution over HTTP and MCP.

**AGP-AT-07 An outside agent mentioned in Chat.** An administrator registers an outside agent by its A2A address and admits it for a group; its name, description and skills come from its card. A member of the group mentions it in a thread about a sheet and is asked once to grant it; the agent reads the sheet as that member and answers in the thread as an app, with its states shown and the task cancellable there. The same event replayed makes no second task. A second member without access to the sheet mentions it, and the agent can read nothing of the sheet for them. Once the task has ended, its credential is refused.

**AGP-AT-08 An outside tool mentioned in Chat.** A member mentions a connector of an outside service in a thread. Their Workspace Agent reads through the member's own connection at once, and a write to the service asks first. A member the connector was not admitted for cannot mention it. With no model configured, the tool is shown disabled with that reason, and AGP-AT-07 still passes.

**AGP-AT-09 A chat platform's connector.** Run for each platform's connector: a delivery whose signature does not verify makes nothing; the same delivery twice makes one task; a speaker who has not linked their account gets the way to sign in and nothing else; for two linked speakers AGP-AT-03 holds in that platform; the contract tests of the connector's interface pass, and what the platform lacks is reported as unsupported.

## 11. The owner's answers

The owner accepted the statement of 2026-11-26 and the lead's review, with these answers:

1. Decision 0042's levels and rule values are the ones used here; "confirm each time" is its "ask first".
2. An organization's agent has two checks, not three (AGP-012).
3. Grants on resources are kept by the server and asked for with `authorization_details`; tokens keep coarse scopes (AGP-023).
4. Refusals keep the existing codes and add `detail.resolution` (AGP-034).
5. A confirmation is bound to a fingerprint of the act and an idempotency key (AGP-031).
6. "My agents" belongs to the identity module and works without Copilot (AGP-040).
7. Undo is offered only for capabilities that declare it (AGP-024, AGP-042).
8. Worktrees cover every kind of document but PDF, which the SDK does not branch (AGP-050).
9. A shared bot links each speaker once and sends a signed statement of who spoke with that person's delegation (AGP-060). Which chat platforms come first is still to be named.
13. Nothing is kept for compatibility before the first release: the coarse consent of decision 0056 is replaced by grants (AGP-023) and removed, and people connect their apps again.
10. A folder's grant covers what is added to it later, while it is inside (AGP-022).
11. A request goes to the owner, any one of a shared drive's managers, then the administrators (AGP-033).
12. Durations take the defaults of AGP-032 as settings.

Accepted the same day, which makes this document version 1.1:

14. Outside agents and outside tools are both supported, registered in one place, admitted and granted the same way: agents over A2A, tools over MCP with the workspace as their client (AGP-080 to AGP-083).
15. A mention gives an outside agent a credential for that one task, for the person who mentioned it, never an access of the bot's own (AGP-084).
16. The places come in this order: the workspace's own Chat, then Slack; each outside chat platform is a connector and a package of its own. Which of Feishu, DingTalk and WeCom follows Slack is named by where the users are, and is still open; this answers what item 9 left open only as far as Slack.
17. A person's own Workspace Agent is not granted item by item: it passes the policy and its person's access, and decision 0042's rules are its delegation (AGP-011). Asked while AP2 was built, because items for it would have refused every agent in use until its person granted it.

Answered on 2026-11-27, on the arrangements made while AP1, AP2, AP6 and AP8 were brought together (section 13):

18. A request for scopes alone gets one item for all its scopes cover, shown on the consent page as an item the person may untick.
19. Once confirmations exist, decision 0042's default "ask first" applies again to an outside app acting for a person, and the confirmation goes to that person. A service account is not asked by a rule nobody set: its grants are administrators' explicit choices, and scheduled work has nobody present. Only where a level did set "ask first" is it asked, and the confirmation goes to those who manage that service account.
20. Work an app started stays the app's; work a module queues itself is checked at each call against grants and access as they stand then; the steps of a flow a person's own agent started are the flow's.
21. The reply an outside bot posts in the thread where its person mentioned it counts as that person's own asking and is not confirmed again; elsewhere it is asked (section 13.1).
22. An administrator's own Workspace Agent may administer whatever `workspace.mcpAdministration` says, confirmed once for the whole set of administration acts it plans, not act by act (section 13.1).

Answered on 2026-11-27, while K1 and AP3 were finished:

23. The workspace's own command line is an outside app: it asks first for acts that cannot be undone or leave the workspace, as built (section 13, item 2). When the person confirms its device sign-in, the consent page offers "Trust this terminal" for 1 hour, 8 hours, 1 day or 7 days; the organization sets the default (8 hours) and the longest (7 days). While the terminal is trusted, a rule that says "ask first" counts as the person's own asking for the calls through that grant, and no confirmation is made; a rule that forbids still forbids, and nothing else changes. The trust is that sign-in's: its tokens and their refreshes carry it, no other token of the app does, and the organization's longest cuts it at each call from when it started, or, turned off, ends every trust; My agents shows "Trusted until …" with "Stop trusting" (`identity.app.trust.end`, which publishes `identity.app.trust.ended`); the command line's `status` shows it; the audit records that a call ran under trust. It is offered only for the device flow, a terminal, never for an app that signs in in a browser or could, nor for a mention task's credential. Google Workspace and Microsoft publish no figure for this; 8 hours and 7 days are AWS IAM Identity Center's default interactive session and its longest until September 2023.
24. Consent defaults: an app's own consent request starts with its boxes empty, as Google's selection screen does; a mention's first consent (`response_type=task_consent`) starts with them ticked (AGP-023). The one item a request for scopes alone is given stays as item 18 and section 13, item 1 say. The trust box of item 23 starts empty.

Answered on 2026-11-28, while AP5 was finished:

25. The document a merge would make, which holds an agent's unmerged changes, is shown only to those who may review or merge the worktree: the document's owner, whoever manages it and its named reviewers, and to the agent that wrote it, for its own. Every other reader of the document sees the worktree's state and whether it fits, not that result (AGP-052).
26. Reading or joining an agent's worktree, its snapshot routes, its collaboration room and its content through the `office.worktree.*` capabilities, needs at least edit access to the document, not read access alone. The worktree's own author, the agent, still reads its own, and those who see the merge's result by item 25 still read the worktree they review: a reviewer the setting names who may only read the document reads it, since the review shows the worktree's own draft where the main document did not move. Readers who are not editors see that a worktree exists and its state, not its content; a control shown to them is disabled with its reason (AGP-051).

Answered on 2026-11-28, while BR4 (Microsoft Teams) was reviewed, and holding for Google Chat (BR5) as well:

27. On a platform whose statement of who spoke does not cover the message, Microsoft Teams, Google Chat and DingTalk's HTTP mode, a mention may be read and answered, but every act of the speaker's agent that writes, sends or deletes waits for that person's own confirmation in the workspace, on the private task page (`#/platform-task/<id>`): a token captured from one message can carry another body naming another person. Section 13.1's "own asking, not asked back" holds only where the statement is signed with the message (Slack, Feishu) or arrives over a connection the workspace opened (Discord). The connector says which it is (`speakerSigned`), and before such a mention is handed over the platform is asked whether the speaker is in the conversation; one who is not makes nothing. A read that sends the person's data to an outside service (an open-world capability, such as `automation.connection.read`) is asked about too.
28. On such a platform (Microsoft Teams, Google Chat, DingTalk's HTTP mode), an answer that uses the person's workspace data is not posted to the conversation directly: it goes to the person alone, on their private task page and, where the platform lets the bot write to them alone, in a private message (Google Chat's message only they can see in the space), and the thread shows only that it was answered privately. The person may then choose "Post to the conversation" (`identity.platform.task.post`), which posts it as their confirmed act; nobody else can. An answer from the prompt alone, which read nothing of theirs, is posted as on any platform. The question a change waits on shows what the call would be made with, such as whom a file is shared with.

## 12. Outside agents and tools, and the places they are met

Section 8 says how several people share one bot in an outside chat. This section sets the whole it is part of: which outside things a person can call on, over which protocol, under which identity, and in which places. It has three layers, protocols, identity and grants, and places, and each can gain a member without the other two changing.

### 12.1 What is called on, and over what

**AGP-080 P0 Two kinds of outside thing**

| Kind | It is | Who does the thinking | How it is reached |
| --- | --- | --- | --- |
| An outside agent | A program with a model and logic of its own: a company's OpenClaw, a customer service agent | It does | Over A2A. It answers where it was mentioned and, where the request needs it, acts on the workspace for the person through MCP, the HTTP API or the command line |
| An outside tool | An API or an MCP server with no agent of its own: a CRM, a ticket system | The person's own Workspace Agent | Through a connection (AGF-021 to AGF-029), with the workspace as the MCP server's client |

Both are supported. They are registered in one place, admitted the same way and bound by the same grants.

**AGP-081 P0 A protocol is an adapter**
Outside agents are spoken to over A2A, at the version the workspace's adapter follows (`protocols/a2a`). Outside tools are MCP servers, or HTTP services with a proof (AGF-022). Ordinary programs receive signed webhooks and act through the HTTP API (CHAT-083). A protocol that appears later is one more adapter: identity, grants and the places do not change for it.

**AGP-082 P0 One registry**
An outside agent is a connector, beside MCP servers and HTTP services, in Admin › Connections › Outside services and agents (AGF-028). An administrator enters its A2A address, and the workspace reads its name, description, picture and skills from its agent card. For an MCP server the administrator enters its address and whether it is used with an account of the organization or by each person signing in with their own (AGF-023, AGF-024). What an outside system says about itself, a card, a tool, a description, is shown to the administrator before it is allowed, is held again when it changes, and is data: the workspace never follows it as an instruction.

**AGP-083 P0 Admitted by the organization, then granted by each person**
An administrator admits a connector for people or groups and says in which places it may be mentioned. That gives it nobody's data (AGP-013). Each person grants it once, the first time they use it, on the grant page (AGP-030), and from then on mentions it without being asked again within that grant. A first mention without a grant answers only its author, with the way to grant; once granted, that mention goes on, within the request's life (AGP-032).

### 12.2 A mention

**AGP-084 P0 One mention, one task, one credential**
A mention of an outside agent makes one task (AGP-002, CHAT-101), and the agent receives a credential made for it. The credential names the person, the agent, the organization and the task; it is good for that task alone and ends with it, at the latest after an access token's life (one hour, decision 0056; a setting). It carries no grants (AGP-023): what the agent may reach with it is the person's grants to that agent, narrowed to the thread and the files the person named, with every check of AGP-011 made at each call. When the agent acts on the workspace, it acts with that person's access, never with an access of the bot's own, and never with that of whoever spoke before (AGP-002).

**AGP-085 P0 What leaves the workspace**
The agent is sent the message that mentions it and references to the thread and the files named. It reads their contents through the workspace with the task's credential, so that each read is checked and recorded; nothing is copied to it beforehand. Sending to an outside agent is an act that leaves the workspace: the policy on data leaving the organization applies to it (AGP-011, check 1; CAT-66). A guest's mention starts nothing (CHAT-064), and an encrypted conversation delivers no mention (CHAT-084).

**AGP-086 P0 A mentioned tool is the Workspace Agent's work**
A mention of an outside tool hands the request to the author's own Workspace Agent, with that connector's allowed operations as its tools for the task. It uses the person's own connection, or an organization connection the person may use (AGF-027), and the rules of connections hold: a read is done at once, a write to the outside service asks first unless the person or an administrator set otherwise (AGF-026, WSA-030). This needs a model: where none is configured, a tool cannot be mentioned and is shown disabled with that reason, while outside agents work as before (AGP-072).

**AGP-087 P0 The answer and the progress, where the mention was made**
An outside agent answers as itself, labeled as an app (CHAT-080), in the thread of the mention. The thread shows the task's state, queued, running, waiting for input, completed, failed or cancelled, and its author cancels it there, which is passed on to the agent (CHAT-102). A result made from material some members cannot read stays in the task's view (CHAT-103). What the agent answers is shown to people and is data for the workspace: nothing in it is followed, and a mention inside it starts no task (CHAT-105). The task appears in its author's activity under "My agents", with the place it came from (AGP-042).

### 12.3 Places

**AGP-088 P0 A place is a way to the same task**
A place is where a mention is made and its answer shown. The first is the workspace's own Chat. Outside chat platforms follow, each through a connector (AGP-089); later ones, a phone, a mention in a mail, a step of a flow, reuse the same task. Every place makes the same task under the same identity, checks and record, and no place adds a permission (AGP-035, AGP-070).

**AGP-089 P1 One connector for each outside chat platform**
Each outside chat platform, Slack, Feishu, DingTalk, WeCom, Microsoft Teams and others after them, is a connector of its own behind one interface. A connector verifies the platform's signature on what it receives, accepts a delivery once and keeps it before answering (as CHAT-091 does for GitHub), resolves the speaker to the workspace account linked to them (AGP-060), hands the mention over as a task, and posts the answer and its states back. It says what it supports, and what a platform lacks is switched off, never imitated. Connectors are optional and independent of each other, and each passes the interface's contract tests. The platform's statement of who spoke only selects a link that person made by signing in to the workspace; nothing else a platform says about a person or their access is trusted.

**AGP-090 P1 Both directions**
Through a connector, a person in an outside chat mentions the workspace's bot and reaches their own Workspace Agent, or the organization's agent where it is admitted there (WA5). An outside agent that has a bot of its own in that chat reaches the workspace as AGP-060 says. Either way the chat delivers and shows, and the workspace decides (AGP-035).

**AGP-091 P1 Setting a platform up**
An administrator sets a platform up once for the organization: the workspace writes the configuration the platform asks of an app, the administrator gives it to the platform and enters the secrets the platform issues in return, which are kept as secrets and not shown again. After that each person links their account the first time they use it (AGP-060) and then only mentions.

### 12.4 Open

Each with the proposal the documents follow until answered:

- **How the task's credential reaches an outside agent.** Proposed: a token the agent obtains by OAuth token exchange (RFC 8693) from a reference in the A2A message, so that the credential itself is never in a message.
- **What the workspace keeps of an outside conversation.** Proposed: only the mention, its task and its answer; the rest of the conversation stays in the platform.
- **Which platform follows Slack.** The owner names it by where the users are (section 11, item 16).

## 13. How the packages were brought together

Three arrangements were made by the lead while AP1, AP2, AP6 and AP8 were brought together (2026-11-27), so that what apps did before these packages still works. The owner answered each on 2026-11-27 (section 11, items 18 to 20), so they are settled as written here.

1. **A request for scopes alone gets one item for all its scopes cover.** An app that asks for `read` and `write` and names no `authorization_details` is given one item for everything those scopes allow, for the organization's default duration; it is listed with the app's other items, ends, and is revoked like any other (AGP-023). The consent page shows it as an item the person may untick. Without it every MCP client that does not yet speak RFC 9396 would be refused each call. An app that names its acts and resources gets exactly those, and no item for the rest.
2. **Who is asked first.** Until confirmations existed, a rule nobody set asked neither an app nor a service account. With confirmations (AGP-031, AP3):
   - **Decision 0042's default "ask first" applies again to an outside app acting for a person.** An act that leaves the workspace or cannot be undone is refused with `approve_yourself` and the id of a request for its confirmation, which goes to that person (AGP-034). Approved, the same call runs once. A level that sets the rule to "allowed" lets such acts through.
   - **A service account is not asked by a rule nobody set.** Its grants are its administrators' explicit choices, and scheduled work has nobody present to ask (AGP-012).
   - **Where a level did set "ask first", a service account is asked, and the confirmation goes to those who manage it**: the member who answers for it (decision 0056), then the organization's administrators (AGP-033). The refusal says `ask_admin` and carries the request's id.
3. **Work an app started stays the app's.** A step of a queued task that names no app runs under the task's delegation and is checked as that app. Work a module queues itself, a scheduled report or a notice's delivery, has no admitted reach to stay within: each call it makes is checked against the grants and access as they stand then (AGP-071). The steps of a flow that a person's own agent started are the flow's: the agent's rule decided when the run started, and the steps are not asked about one by one.

### 13.1 Settled by the owner on 2026-11-27

- **What a person asked for themselves is not asked back.** A mention a chat platform signed for a speaker who linked their account (AGP-060) is that person's own asking: queuing their agent's run for it needs no confirmation, while a rule that forbids still forbids.
- **Unless the platform does not prove who spoke with the message** (the owner, 2026-11-28; section 11, items 27 and 28). Where a connector declares its speaker's statement unsigned (`speakerSigned` false: Microsoft Teams, Google Chat, DingTalk's HTTP mode), each act of the person's agent that writes, sends or deletes, and each read that sends their data to an outside service, waits for that person's own yes on the private task page, whatever their rules allow; a speaker the platform does not place in the conversation makes nothing; and an answer that used the person's data goes to them alone, the thread showing only that it was answered privately, until they choose to post it to the conversation themselves.
- **The answer goes back where it was asked without asking again.** The reply of an outside bot for a linked speaker (`identity.platform.mention.reply`), posted in the thread where that person made the mention, counts as their own asking and is not confirmed again: it goes to the person who asked, in the conversation they are in. Posting anywhere else, or anything else the run does outside the workspace, is asked about as any act is. Safe and easy to use at once was the owner's aim.
- **An administrator's own agent administers, confirmed once for a whole plan.** A person's own Workspace Agent acting for an administrator may call administration capabilities whether or not the organization opened administration to outside programs (`workspace.mcpAdministration`, which keeps governing outside apps only). It does not ask about each act: it shows the administrator the whole set of administration acts it means to make (the plan of a runbook, with each act and its effect), the administrator reviews and approves the set once, and the approved set runs, each act still under the administrator's access and the levels' rules and each recorded; anything outside the approved set is asked about again. This holds in a conversation of the administrator with their own agent, there and then; working on its own, in a mention's task or as a flow's step, the agent is not offered administration. A person's own agent asks through the request service, as an app does: a confirmation of one act, a proposal, or a plan, each decided by the person signed in; an app cannot give its person's answer (AGP-035).
