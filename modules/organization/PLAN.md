# Organization: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W4.1: Workspace everywhere

Needs: W3, D1.

1. A workspace id on every existing table, with the migration for both databases
2. The execution context carries the workspace; every query is scoped by it

Proves: AT-23.

## W4.2: Members

Needs: W4.1.

1. Create an organization with its first administrator from the command line
2. Invite, accept, suspend, remove; guests

Proves: AT-01, AT-03, AT-04.

Can run beside: W5a contracts.

## W4.3: Groups

Needs: W4.2.

1. Groups and membership of groups; `groupsOf` for authorization

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
