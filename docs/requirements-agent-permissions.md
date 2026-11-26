# Open Workspace supplementary requirements: permissions and consent for agents

Version: 1.0
Date: 2026-11-26
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: identity, authorization, every module's capabilities, Copilot and the Workspace Agent, Office, the protocols, the command line, automation, testing

Written in English from the owner's statement of 2026-11-26 on permissions for agents inside and outside the workspace, with the lead's review and the owner's answers of the same day (section 11). It extends [decision 0042](decisions/0042-agent-permissions.md) (the levels of the agent's rules), [decision 0056](decisions/0056-service-accounts-and-consent.md) (service accounts and consent) and [the requirements that make every app usable by programs and agents](requirements-agent-friendly.md). The choices it rests on are recorded in [decision 0069](decisions/0069-agent-delegation-and-confirmations.md).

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

**AGP-011 P0 Three checks for an agent acting for a person**
Before a capability runs for a person's agent, inside or outside, the server answers three questions, in this order, and all three must hold:

| Check | The question | When it fails |
| --- | --- | --- |
| 1. Policy | Do the levels' rules allow this agent or app this act on this kind of data? (Does the company allow the sales team to use this assistant? May quote data go to this outside app?) | Where an exception may be asked, the request goes to the administrator the rule names; where the act is forbidden, the refusal says which rule and level |
| 2. The person's own access | May the person do this to this resource at all? (Can Xiao Wang edit this quote sheet?) | A request to whoever may grant it by the resource's own rules: its owner, a shared drive's manager (AGP-033) |
| 3. Delegation | Did the person give this agent this act on this resource, and does that grant still hold? | The person decides; the agent asks them (AGP-030) |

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
A token identifies the person, the app and the organization, and carries only coarse scopes (`read`, `write`, `administer`). The grants on resources are kept by the server and checked at each call. The consent page asks for them as a list of acts on resources (OAuth's Rich Authorization Requests, RFC 9396, `authorization_details`), each of which the person may untick. Revoking one grant changes no token.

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

## 7. Agent changes need review

**AGP-050 P0 A document setting, off by default**
"Agent changes need review" is a setting of a document, off by default, with two controls:

1. Administrators decide whether the organization offers worktrees at all; in a deployment of one person, its owner does.
2. The document's owner decides whether it is on for that document; for a file in a shared drive, whoever may manage that file. Edit access, and an agent's grant to edit content, never include changing this setting.

It applies to sheets, documents, slides, smart documents, bases and boards: every kind of document except PDF, which the Univer SDK does not branch. For a PDF the setting is shown disabled with that reason.

**AGP-051 P0 What it changes**

| The setting | People | Agents |
| --- | --- | --- |
| Off (default) | Edit the main document with edit access | Inside and outside agents with a grant edit the main document |
| On | People with edit access keep editing the main document, and may join an agent's worktree | Every change by Copilot, the agent working on its own and outside agents to this document's content goes into a worktree, even an agent acting for the owner |

**AGP-052 P0 Reviewing and merging**
One task keeps writing to the same worktree. An agent may submit it for review; it never approves or merges its own changes, whatever its edit access. The owner, or a reviewer given the right to merge, merges; merging checks the merger's access and the target version at that moment. Turning the setting off keeps existing worktrees for review: none is merged on its own, and no task queued before may then write to the main document.

**AGP-053 P0 Enforced by the server**
The rule is enforced by the server for every way in: the HTTP API, MCP, the command line, collaborative editing and tasks that write back. A browser agent driving a person's ordinary session cannot be told from the person; to keep "every agent change is reviewed", a browser agent works through a session that names its delegation. The record ties together who wrote the worktree, who reviewed it and who merged it.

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

**AGP-AT-04 Agent changes need review.** The owner turns the setting on for a quote sheet. Inside and outside agents can only write a worktree; people still edit the main document or join the worktree; the main document shows the agents' change only after a reviewer merges it. An agent cannot merge its own worktree.

**AGP-AT-05 A request routed and kept.** An agent of a person without access to a file in a shared drive is refused with `ask_resource_owner` and a request id; a manager of the drive approves it from a phone; the agent's task resumes and the act runs once; a request not decided within its life lapses and says so.

**AGP-AT-06 Programs are told the way out.** Each situation of AGP-034 answers its code and resolution over HTTP and MCP.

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
