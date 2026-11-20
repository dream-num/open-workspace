# Chat: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## M1.1: Rooms and messages

Needs: W4, W5, W7.

1. The contract; rooms, members, messages; the live channel

Proves: Scenarios of its own; AT-20 still passes without the module.

## M1.2: Being told

Needs: M1.1.

1. Notifications and unread counts; mentions; files as references

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
