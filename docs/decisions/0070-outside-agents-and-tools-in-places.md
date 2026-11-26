# 0070 Outside agents and tools are connectors, a mention is one task with its own credential, and each chat platform is a connector

Date: 2026-11-26. Status: accepted, by the owner's acceptance of the lead's proposal that day ([requirements-agent-permissions.md](../requirements-agent-permissions.md), section 11, items 14 to 16, and section 12). Extends [decision 0055](0055-connections-to-outside-services.md) (connections to outside services) and [decision 0069](0069-agent-delegation-and-confirmations.md) (grants, and shared bots in its item 9); replaces neither.

## Context

The owner asked whether an outside agent or application, Slack's for example, can be called on by a mention, in the workspace and from outside chats, and whether that can be open to any application and not built for one.

Most of what it needs exists or is planned, each for its own purpose:

- apps and service accounts sign in (K1, K6), and act through MCP, the HTTP API and the command line;
- Chat's requirements deliver signed events to apps that subscribed, and turn a mention of `@workspacebot` into a task (CHAT-080 to CHAT-084, CHAT-100 to CHAT-105);
- flows call an outside agent over A2A 1.0 as a step (F4), and outside MCP servers are connectors with the workspace as their client (X8, decision 0055);
- grants bound to acts and resources, and a shared bot that knows who spoke, are in decision 0069 (AP1, AP2, AP6).

What was missing is what joins them: one place an outside agent is registered, a mention that reaches it, the access it gets for that mention, and one way to add a chat platform. Decision 0069's item 9 covered an outside bot shared in an outside chat, and neither a mention in the workspace's own Chat nor the workspace's own agent appearing outside.

## Decision

1. **Two kinds, both supported.** An outside agent has a model and logic of its own and is spoken to over A2A. An outside tool is an MCP server or an HTTP service with no agent of its own, and the person's own Workspace Agent uses it. Both can be mentioned.
2. **Three layers.** Protocols (A2A for agents, MCP for tools, signed webhooks and the HTTP API for ordinary programs), identity and grants (decision 0069), and places (the workspace's Chat, outside chat platforms, later ones). A new protocol is an adapter and a new place is a connector; neither changes the other two layers.
3. **One registry.** An outside agent is a connector of decision 0055, beside MCP servers and HTTP services, in Admin › Apps › Connections. Its name, description, picture and skills are read from its agent card. What an outside system says about itself is shown to an administrator before it is allowed, held again when it changes, and never followed as an instruction.
4. **Admitted by the organization, granted by each person.** An administrator admits a connector for people or groups and for places; each person grants it once on first use, by the grants of decision 0069.
5. **A mention is one task with a credential of its own.** The credential names the person, the agent, the organization and the task, ends with the task and at the latest after an access token's life, and carries no grants: the server looks them up at each call, narrowed to the thread and the files the person named. The agent acts with that person's access, never with one of its own.
6. **Contents are read back, not sent ahead.** The agent gets the message and references; it reads contents through the workspace with the task's credential, so each read is checked and recorded. Sending to an outside agent is an act that leaves the workspace and falls under the policy on data leaving the organization.
7. **A mentioned tool is the Workspace Agent's work**, under decision 0055's rules: it reads at once and asks before it writes outside. It needs a model; outside agents do not.
8. **The answer and the progress appear where the mention was made**, as Chat's requirements already say for `@workspacebot`; what an outside agent answers is data.
9. **Each outside chat platform is a connector behind one interface**, in a package of its own: it verifies the platform's signature, takes a delivery once, resolves the speaker to a linked account, hands the mention over as a task and posts the answer back. It works in both directions: the workspace's agents can be reached from the platform, and an outside agent's own bot there reaches the workspace as decision 0069's item 9 says.
10. **Order.** The workspace's own Chat first, then Slack. The owner names what follows among Feishu, DingTalk and WeCom by where the users are.

## Alternatives

- **A registry of chat bots apart from connections.** Rejected: administrators would admit the same outside system in two places, with two audiences and two sets of rules.
- **Webhooks and the HTTP API as the only way to an outside agent.** Not chosen as the only way: they stay for ordinary programs (CHAT-083), but every agent would need code written for the workspace. A2A is the open protocol for handing an agent a task, and the workspace already speaks it.
- **A standing credential for each bot, with the speaker's name passed along.** Rejected, as in decision 0069: anyone in the conversation could act with the bot's access, and the workspace could not tell for whom.
- **The grants written into the task's credential.** Rejected, as in decision 0069: revoking one item would not reach a credential already issued.
- **Sending the thread and the files with the mention.** Rejected: contents would leave before any check on that file ran, and nothing would record what was read.
- **Bridges that mirror whole conversations between Chat and outside platforms.** Not chosen: a bridge copies conversations and speaks for people through accounts of its own, so no speaker's statement can be verified, and far more leaves each side than a mention needs. Chat's requirements leave bridges for later; this decision does not need them.
- **One package for every chat platform.** Rejected: the platforms share nothing but the interface, and separate packages are built in parallel and installed one by one.

## Consequences

- The requirements on permissions for agents become version 1.1 with AGP-080 to AGP-091 and AGP-AT-07 to AGP-AT-09.
- AP6 becomes the shared architecture and the workspace's Chat as the first place. What it held, shared bots in outside chats (AGP-060, AGP-061), moves to AP8 with the connector's interface and Slack. AP9 to AP12 are one platform each ([roadmap](../roadmap.md#agent-permissions)).
- Chat's pilot "Agent tasks in a thread" and AP6 use one task contract: `@workspacebot` and a mentioned outside agent differ in who answers, not in how the task is made, bounded and shown.
- `connectors/` gains a part for each chat platform when its package starts. The connectors' rule holds: a platform's statement of who spoke only selects a link the person made by signing in to the workspace.

## Open

- How the task's credential reaches an outside agent. Proposed: OAuth token exchange (RFC 8693) from a reference in the A2A message.
- What the workspace keeps of an outside conversation. Proposed: only the mention, its task and its answer.
- Which platform follows Slack.
