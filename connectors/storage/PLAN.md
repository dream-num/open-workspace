# Blob storage: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## N1: The interface and two stores (done)

Needs: W3. W11's storage part, brought forward for several machines.

1. `BlobStorage` as a port of the server core, with its contract kit — done
2. `local.ts`, the data directory, where Drive's bytes already were — done
3. `s3.ts` with `@aws-sdk/client-s3`, tested against a stand-in object store — done
4. Drive's bytes and the Univer SDK's files and sheet blocks on the chosen store — done
5. Cleanup that never removes a referenced version: after the change commits, and a sweep — done
6. `pnpm storage:move` from the data directory to an object store — done

Proves: the contract on both stores; AT-14; uploads, conversions and editing the same on both stores (`tests/storage.spec.ts`, `apps/api/src/storage.test.ts`).

## N1, a real store

1. The contract, `apps/api/src/storage.test.ts` and `tests/storage.spec.ts` against SeaweedFS and one cloud store, with `WORKSPACE_TEST_S3_ENDPOINT`

Can run beside: anything.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
