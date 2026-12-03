# 0055 Connections to outside services: MCP servers first, personal and organizational, for flows, Copilot and the agent

Date: 2026-11-23. Status: accepted.

## Context

The requirements had outside services for flows only: an administrator registers a service with a proof of the organization's, names the operations and the people who may use it in their flows, and a flow calls through that connection (AGF-013 to AGF-015, package X6). Three things were not said: a person signing in to a service with their own account; an outside MCP server as the thing connected to, with the workspace as its client; and Copilot and the Workspace Agent using a connection as a flow does.

On 2026-11-23 the owner set out the rule: the third party decides what an account or an application's credential can reach, and the workspace's administrators decide who may use a connection and which operations they may call; a connection through MCP follows the same logic. The owner asked for personal connections that administrators approve by connector and audience, organization connections configured by administrators with an integration account, and a place where a person and an administrator each manage them, for flows, for Copilot and for the agent working on its own. Asked four questions, the owner accepted each proposal.

## Decision

1. **One kind of connection for three users.** A flow's steps, Copilot in conversation and the Workspace Agent on its own reach outside services through the same connections under the same rules.
2. **MCP servers are the general connector.** A connector is an MCP server, whose tools become the operations, or an HTTP service with a proof as AGF-013 has it. A well-known service is an entry with its address and sign-in filled in; integrations are not written one service at a time.
3. **Personal connections are approved by connector and audience.** An administrator allows a connector, with its operations, for people or groups; each of them signs in with their own account, and nobody approves person by person. Such a connection is used only for its person and reaches what that person can reach there.
4. **Organization connections are configured by administrators** with an integration account, and name the people, groups and flows that may use them.
5. **Administrators add connectors.** An organization may let people add MCP servers for their own use; that is off by default, and what people add is listed for administrators, who can turn any of it off.
6. **Read or write, decided conservatively.** An administrator ticks the operations allowed. An MCP tool that declares itself read-only is a read; every other tool is a write.
7. **On its own, the agent reads and asks before it writes.** A person's flows, Copilot and agent use that person's connection, in the background as well. A write to an outside service is an act that leaves the workspace, which the agent's rules make "ask first" unless its person or an administrator set otherwise. An organization's flows use an organization connection.
8. **The workspace's approval is the workspace's only.** Where the service wants its own administrator to approve the application, that happens there.
9. **Two places.** A person manages theirs in Settings › Connections; administrators manage connectors, audiences and organization connections in Admin › Apps › Connections.

## Alternatives

- A connector written by hand for each service. Not chosen: MCP is what services publish for exactly this, and one client serves them all.
- Letting everyone add any MCP server. Not chosen as the default: a server's tools and their descriptions come from outside, and an administrator should see them first.
- Trusting a tool's name or description to tell reading from writing. Not chosen: only the tool's own declaration counts, and silence means write.
- Keeping personal connections out of background work. Not chosen: a person's own flows and their agent are what the connection is for; the agent's rules already hold a write back.

## Consequences

- The requirements for programs and agents become version 1.5 with AGF-021 to AGF-029 and AGT-17 to AGT-23.
- X6 keeps organization connections for flows. Package X8 adds MCP servers as connectors, personal connections, their use by Copilot and the agent, and the two pages.
- A flow shared as a copy does not carry a personal connection: whoever turns the copy on connects their own.
- A tool that an outside server adds or changes is off until an administrator allows it, so a server cannot change what was approved.

## Selected sources for a private question

A person may explicitly select multiple accounts and qualified workspace source types for one private secretary turn. Copilot asks Automation to discover operations and execute the selected reads. The account grant is pinned when the person selects it or starts the run. The provider continues to decide which records that grant may read. Approved HTTP GET operations can be offered under the same boundary by the owner of an organization connection.

The query goes to the remote provider on demand. Persisting a second CRM index under an organization account would couple the workspace to each provider's record ACLs, change feed and deletion semantics. Instead, source-scoped answers are private to the run and each disclosure verifies the evidence again. This trades extra read calls and sensitivity to provider availability for revocation on a subsequent read. Operation results supply the record IDs and optional navigation links.

## Open

- Which sign-ins an MCP connector supports at first. Proposed: OAuth as the MCP specification describes it, and a key.
- Whether the well-known entries come with the workspace or from a list an administrator fetches. Proposed: a small list with the workspace, each entry only an address and a sign-in.
