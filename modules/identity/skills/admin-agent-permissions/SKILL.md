---
name: admin-agent-permissions
description: How agents' permissions are decided and administered in an organization - the three checks, requests (grants, confirmations, access, exceptions) and who decides each, the life of a request, "ask first" for inside agents, outside apps and service accounts, what an app may be granted and for how long, My agents, and "Agent changes need review" with offering worktrees. For an administrator's agent; read it before changing grant durations, app access, the life of requests or the worktree switch, or when someone asks why an agent waits or was refused.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Agents' permissions, requests and reviewed changes

Open Workspace {{version}}. Use this when an administrator asks how agents are kept within bounds, why an agent's call waits or was refused, who must approve something, or wants document changes made by agents to be reviewed before they reach the document. An agent never holds more than whom it acts for. Before a capability runs for an outside agent acting for a person, three things must hold, in this order: **the policy** (the levels' rules allow this agent this act), **the person's own access** to the resource, and **the delegation** (the person granted this app this act on this resource, and it still holds). A person's own Workspace Agent passes the first two; its delegation is the rules of the skill `admin-agent-rules`, not grants item by item. A service account has two checks: the policy and its own grants. What the rules are for inside agents is that skill's; this one is how asking, deciding and reviewing work, and what administrators set for apps.

You are an agent under these same rules. Never decide a request, approve a confirmation or loosen a rule to get your own task done: say what stops you, and let the person whose decision it is decide.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:workspace.request.list` with `role` `decider`: the requests the caller may decide now, each with what is asked, who decides, where it stands and when it ends; with `role` `asker`, those the caller made. `capability:workspace.request.get` for one.
- `capability:admin.setting.list` with scope `organization`: `setting:workspace.requestLifeDays`, `setting:identity.appAccess`, `setting:identity.grantDefault`, `setting:identity.grantMaximum`, `setting:identity.grantUntilRevoked`, `setting:identity.grantAppRules` and `setting:features.worktree.enabled`, each with its value and version.
- An app's grants: `capability:identity.grant.list` with the app's id (each person's grant, its scopes and times), then `capability:identity.grant.item.list` with a grant for its items: each act on which resource, until when, whether each use is confirmed, revoked or not.
- Why one call waited or was refused: the refusal's `detail.resolution` and `detail.request`, and `capability:admin.audit.list`, which records each act with the task, the operation and the grant it ran under.

## Steps

**Requests, and who decides them.** Whatever must be asked of someone is one request, kept by the server and decided signed in to the workspace, on the page at `#/requests`, from a phone or from the link it carries; never through an app, an agent or a flow, so `capability:workspace.request.decide` is the person's own and is not among your tools. Its kinds:

| Kind | Asked when | Decided by |
| --- | --- | --- |
| `grant` | An outside app asks its person for an act on a resource it was not given | That person alone |
| `confirmation` | A rule says "ask first" about one act: the request is bound to a fingerprint of the act as shown (recipients, attachments, audience, version), so a changed act is asked again | The person the agent acts for, alone; for a service account, those who manage it, then the organization's administrators |
| `access` | The person's own access falls short | Whoever may grant it by the resource's own rules: a file's owner, a shared drive's managers (any one of them), then the organization's administrators |
| `exception` | A rule forbids an act and allows exceptions | The administrator the rule names, or else the organization's administrators |

A stage nobody answers within the request's life passes it to the next; after the last it lapses and says so. The life is `setting:workspace.requestLifeDays` (7 days), independent of how long what it asks for would last. A task whose step waits for a request does not fail: it says which request it waits for in `waitingFor` and goes on when it is approved, once, however often it was approved or retried. Administrators never answer for a person's own grant or confirmation: an administrator's yes would let an app act as that person on someone else's word.

When the administrator asks you to help with their requests: list them with `role` `decider`, read each to them (what, for whom, what approving does), and send them to its link to decide. Do not tell them what to decide.

**"Ask first".**

- A person's own Workspace Agent: the rules of the skill `admin-agent-rules` (`allowed`, `ask`, `forbidden` by kind of act, toward whom and per app). Its "ask" is a confirmation request to its person, decided in Copilot's panel, on the request's page or on the Agent page (`capability:workspace.request.list` with `role` `decider`).
- An outside app acting for a person: by default an act that leaves the workspace or cannot be undone is refused with `approve_yourself` and a confirmation request to that person; the same call made again after approval runs once. A person may also require a confirmation for every use of one grant's item (`capability:identity.app.grant.narrow` with `confirm`).
- A service account is not asked by a default: only where a level set "ask first", and then its managers decide, and the refusal says `ask_admin`.
- An administrator's own agent, in a conversation with that administrator, asks once for a whole plan of administration acts (a request of the kind `plan`, requirements-agent-permissions.md, section 13.1); each act then runs once and is checked again as things are then. Working on its own, in a mention's task or as a flow's step, it is offered no administration.

**What apps may be granted, and for how long.** Each person grants each app for themselves; admitting an app to the organization gives it nobody's files, mail or calendar.

- `setting:identity.appAccess`: `any` (people may grant any app the administrators did not block) or `trusted` (only apps the administrators trust, in Admin › Security › App access control). Turning it to `trusted` refuses every untrusted app's next call for everyone: ask first.
- Durations a person chooses from: `setting:identity.grantDefault` (30 days), `setting:identity.grantMaximum` (90 days), `setting:identity.grantUntilRevoked` (off), and per app `setting:identity.grantAppRules`, one entry per app: its client id, its default, its longest and whether "until revoked" is offered, such as `sales P1D P7D false`. The values are `once`, `P1D`, `P7D`, `P30D`, `P90D` and, where allowed, `until_revoked`.
- Taking one person's grant of an app away: `capability:identity.grant.revoke` with the `grant`, `expectedWorkspace` and `expectedGrantedAt` read from the list. Its tokens stop at once. It changes what that person's app can do: ask first.

**My agents** is each person's own page, in their account menu: their Workspace Agent and every app they connected, per organization, with what each may do, who granted it, until when, and what each did, by task. A person narrows or takes back an item, disconnects an app, pauses their own agent (`capability:identity.agent.pause`) and undoes an act where its capability declares an undo. It is theirs: you do not act on another person's page. Administrators read a service account's activity with `capability:identity.serviceaccount.activity.list`, and stop people's Workspace Agents with the skill `admin-agent-rules`.

**Agent changes need review.** Three layers work together:

1. The organization offers worktrees at all: `setting:features.worktree.enabled`, "Offer worktrees" in Admin › Apps › Features, off by default. Ask before turning it off while documents have their review on: an agent's change to such a document is then refused with `not_enabled`, and its worktrees are kept and not shown until it is on again.
2. Initiation-based pending-change defaults (in the skill `admin-agent-rules`): when worktrees are offered, changes the person asks their own secretary to make apply directly by default (with version attribution `"by your secretary"` and one-step undo), while autonomous work (schedules, routines, flows, mention tasks, other people's agents and outside apps) lands in a worktree as a pending change by default.
3. Each document's "Agent changes need review" (File › Agent changes in the editor): only a person who manages the document, its owner or, in a shared drive, whoever manages the file, turns it on or off and names reviewers. `capability:office.review.get` reads it; `capability:office.review.update` refuses every agent, an app and a service account, whatever they were granted, and refuses you too. Tell the administrator who manages the document and send them there.

When a document's strict switch is on, or an autonomous/pending rule applies, every agent change goes into its own worktree; people keep editing the main document and may join a worktree. The agent submits (`capability:office.worktree.submit`); a person who manages the document or is one of its reviewers reviews (`capability:office.worktree.review`) and merges (`capability:office.worktree.merge`, after `capability:office.worktree.preview`) or confirms from Pending Changes; an agent never reviews, confirms or merges, its own worktree included. Every kind of document branches but PDF.

**A trusted terminal.** A person who signs a program in on a device (the command line) may trust that terminal for a while; while it holds, what asks first does not ask for the calls made from that sign-in, and what is forbidden stays forbidden. Two settings:

1. `setting:identity.terminalTrustMaximum` (P7D unless changed): the longest a person may trust a terminal for, PT1H, PT8H, P1D or P7D, or `off` to offer none. Shortened, it shortens every trust that stands from its next call; `off` trusts no terminal while it is set. Ask first before lengthening it: a longer trust means fewer confirmations.
2. `setting:identity.terminalTrustDefault` (PT8H unless changed): the duration first offered, never longer than the maximum.

A person ends their own terminal's trust in My agents ("Stop trusting"); a new sign-in of the same program ends the trust that stood.

## Outside the workspace

Nothing. Which apps to trust, how long grants may last and which documents need review are the organization's decisions; where a works council or a policy has a say, the administrator asks them, not you.

## Verify

- `capability:admin.setting.list`: the durations, the app access, the life of requests and the worktree switch as set.
- `capability:identity.grant.item.list` for a grant after a change: the items as expected, a revoked one with its time.
- `capability:workspace.request.get` for a request: its state and who decides it now.
- `capability:office.worktree.list` for a document with review on: its worktrees and their states. Say that you saw the records, not the person's screen, and not another person's decisions as they made them.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` with `approve_yourself` and a request | A rule says ask first: the person the agent acts for approves at the request's link, then the same call is made again with the same input |
| `forbidden` with `ask_resource_owner` | The person lacks access: the file's owner or a shared drive's manager decides, then the administrators |
| `forbidden` with `ask_admin` | A service account's act that a level asks first about, or an exception: its managers or the named administrator decide |
| `forbidden` with `forbidden_by_policy`, a rule and a level | That rule forbids it and allows no exception: the level that set it changes it, or not |
| A request lapsed | Nobody decided within `setting:workspace.requestLifeDays`: ask again |
| An agent's change to a document is refused with `not_enabled` | The document's review is on and the organization does not offer worktrees: offer them, or its manager turns the review off |
| An agent asks again after approval | What it would do changed since (a recipient, an attachment, a version), or it called under another idempotency key: that is another act |
| `conflict` | Someone saved since it was read: read again |

## Undo

- A setting changed with no `value` takes the default or the level above again; `capability:admin.setting.history` has the value before.
- A revoked grant is not restored: the person grants the app again when it asks.
- Turning the worktree switch off keeps every worktree and merges none; on again shows them for review.
- A decided request is not undone; a waiting one is taken back by whoever asked (`capability:workspace.request.cancel`).
