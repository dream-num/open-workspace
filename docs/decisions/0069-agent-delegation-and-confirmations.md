# 0069 Agents act by grants bound to acts and resources, confirmed acts are fingerprinted, and refusals say the way out

Date: 2026-11-26. Status: accepted, by the owner's statement and answers of that day ([requirements-agent-permissions.md](../requirements-agent-permissions.md), section 11). Extends [decision 0042](0042-agent-permissions.md) (the levels of the agent's rules) and [decision 0056](0056-service-accounts-and-consent.md) (service accounts and consent); replaces neither.

## Context

The workspace has agents of its own (a person's Workspace Agent, an organization's agent) and agents that run outside it and act through MCP, the command line or the HTTP API. Decision 0042 set the levels a rule comes from and what the agent's rules govern, but only for the inside agent's tool gate. Decision 0056 gave outside apps a person's consent and gave organizations service accounts, with consent by coarse scopes. What was missing:

- a grant that names an act on a resource, taken back one item at a time;
- the same checks for outside apps as for the inside agent;
- one way to ask: for a grant, for this one act, for access the person lacks; and a program told which of these applies;
- one place where a person sees every agent's permissions and activity, without Copilot;
- a document whose agent changes are reviewed before they reach it;
- a group chat where several people use one bot.

## Decision

1. **Checks.** An agent acting for a person passes three checks before each call: the policy of the four levels (0042), the person's own access to the resource, and the person's grant to that agent for that act on that resource. An agent acting for the organization is a service account and passes two: the policy, and the service account's own grants on the resource. Its grants are its delegation; there is no third layer to manage elsewhere.
2. **Grants are kept by the server.** A grant names its organization, granter, agent or app, the identity it acts for, its acts, its resources and audience, its end, whether each use is confirmed, its source and its revocation. A token carries only who, through which app, in which organization and coarse scopes; the grants are looked up at each call. The consent page asks for them as OAuth Rich Authorization Requests (RFC 9396, `authorization_details`), each item its own box. A grant on a folder or a shared drive covers what is inside it while it is inside, including what is added later, as Drive's sharing does.
3. **Each capability declares its act, its resource kind, whom else it reaches, and its undo.** Grants and policies name these; "My agents" offers undo only where a capability declares one.
4. **A confirmation is bound to a fingerprint.** "Ask first" asks about one act and records a fingerprint of what was shown (recipients, attachments and their versions, guests, audience, target version) with an idempotency key. The act runs only if its fingerprint still matches; approving twice, a retry or a resumed task runs it once.
5. **One request service.** A request for a grant, for an exception to a policy or for access to a resource has its own expiry (7 days by default), independent of the grant it asks for, and is routed: a resource's owner; in a shared drive, any one of its managers; when the owner has left or has not answered in time, the drive's managers and then the organization's administrators; a policy's exception to the administrator the rule names.
6. **Refusals keep their codes and add the way out.** `unauthenticated`, `forbidden` and `not_enabled` stay as published; `detail.resolution` says `sign_in`, `approve_yourself`, `ask_resource_owner`, `ask_admin`, `forbidden_by_policy` or `not_enabled`, with the request's id, state and link where there is one. No new error code is added.
7. **"My agents" belongs to identity.** Each person's account menu lists their inside agent and every outside agent or app, with what each may do and what each did, by task. It works without Copilot and without a model. Copilot's activity list and the audit record feed it; the person's activity and the administrators' audit share the task, operation and grant ids.
8. **"Agent changes need review" is a document setting.** Off by default; offered where the organization allows worktrees; turned on by the document's owner, or for a shared drive's file by whoever may manage it. On, every agent's change to the document's content goes to a worktree; an agent never merges its own; people keep editing the main document. It covers every kind of Univer document but PDF, which the SDK does not branch. It is enforced by the server for every way in, collaborative editing included.
9. **Shared bots link each speaker.** Each person links their chat account to their workspace account once, granting the bot. The bot's gateway sends with each request the chat platform's signed statement of who spoke and that person's own delegation, and never holds a credential that can act for anyone. The bot's scheduled team work runs as the organization's service account.
10. **Queued work is checked again.** A task keeps the reach it was made with; before it resumes, retries, reads a new resource, writes back or delivers, its identity's grants are checked again. A grant added later does not widen it.

## Alternatives

- **Fine-grained scopes in tokens.** Rejected: tokens would grow with every resource, and taking back one item would mean a new token for the app.
- **New error codes for each way out.** Rejected: they would break every caller of the published codes. `detail` was made for this (AGF-019).
- **A third check for service accounts, managed apart from their resource grants.** Rejected: two places to manage one thing, with no case one covers and the other does not.
- **The activity page in Copilot.** Rejected: it would be missing where Copilot is not installed or no model is configured, which is where outside agents matter most.
- **A shared bot holding one powerful credential and passing the speaker's name.** Rejected: the workspace could not tell who spoke, and anyone in the chat could act with the bot's access.

## Consequences

- Identity gains the grant store, `authorization_details` on its consent page, and "My agents". Decision 0056's coarse consent is replaced, not kept beside the grants: before the first release nothing is kept for compatibility, so apps already connected are connected again.
- The execution pipeline runs 0042's policy for every agent and app, not only the inside agent's tool gate, and checks grants on resources after the person's own access.
- The catalog's capability schema gains the act, the resource kind, whom it reaches and its undo, by addition; every module fills them as its capabilities are touched.
- Office's worktree, off in this release, gains its way to be turned on, per document, with merging by people only.
- The work is planned as packages AP1 to AP7 in the [roadmap](../roadmap.md#agent-permissions).
