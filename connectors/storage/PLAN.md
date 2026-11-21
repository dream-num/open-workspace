# Blob storage: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W11: The interface and two stores

Needs: W5.

1. Move the files module's disk writes behind `BlobStorage`
2. `s3.ts` with a public client library
3. Cleanup that never removes a referenced version

Proves: The contract kit on both; AT-14.

Can run beside: The Nextcloud prototype.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
