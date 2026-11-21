# 0028 Every app for programs and agents: all capabilities on every channel, every change an event, signed webhooks out, a command line made from the catalog

Date: 2026-11-21. Status: accepted for the rule, by the owner's statement of that day; the formats are proposed.

## Context

The owner stated that every app must support MCP and the command line, be programmable through the API, and work with events and callbacks in the workspace's automation ([requirements-agent-friendly.md](../requirements-agent-friendly.md)). The platform already has one capability registry served over HTTP, MCP and flows, an outbox of events in CloudEvents, tasks, delegation for apps (K1) and a command line with a generic `call` (W9). What was not settled:

- whether the rule is a hope or a check a feature cannot pass without;
- how outside programs follow events and long work: polling only, webhooks in a format of the project's own, or an open signature scheme;
- whether the command line's commands are written one by one per app or made from the catalog;
- whether programs get a client library or only the description.

## Decision

1. **A check, not a hope.** A feature is finished only with its capabilities, events and commands, tested through HTTP and MCP; `pnpm check` refuses a capability without a schema, a description, or a reason for a channel it leaves out, and an event without a schema. The repository guide's "Done means" says so.
2. **Signed webhooks in open formats.** Outside subscribers get deliveries in the CloudEvents envelope the outbox already uses, signed by the Standard Webhooks scheme: a `webhook-id` that stays the same across attempts, a `webhook-timestamp`, and a `webhook-signature` that is an HMAC-SHA256 over both and the raw body, with a secret per subscription that can be rotated. Receivers can use existing libraries. Access is checked again before each attempt, and a cursor lets a subscriber read what it missed.
3. **Callbacks are task events.** A long capability answers with its task; a caller asks, waits, or receives the task's events at an address, the same way as any subscription.
4. **The command line is made from the catalog.** `open-workspace <module> <noun> <verb>` exists for every capability served on the command line, with JSON in and out and exit codes from the standard errors; a few commands that need several calls are made by hand. A new module's commands appear with its capabilities, with no change to the command line.
5. **A typed client from the description.** The OpenAPI description is published, and a TypeScript client generated from it is published on the public registry.

## Consequences

- The roadmap gets packages X1 to X5: subscriptions and webhooks on the outbox, the generated command line, the published description and client, the check and MCP's annotations, and the developer page in Admin.
- Every module's design lists its capabilities and events; the requirements of Chat, Mail and Sites already name theirs.
- Webhook deliveries are work on the queues (W14) and count against the organization's limits.
- The command line keeps no implementation of its own, as today.
