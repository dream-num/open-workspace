# 0045 A restore starts held, invalidates every session, and applies again the revocations a journal outside the machine kept

Date: 2026-11-22. Status: accepted, by the owner's plan for the first enterprise release and answer of that day.

## Context

The owner's plan asks that restoring a backup check the latest membership and revocations and issue sessions again, so that an old backup does not reopen access taken away since ([requirements-enterprise-release.md](../requirements-enterprise-release.md), section 2.4). A backup holds the state of its moment; a share taken back an hour later is not in it, and nothing restored from it can know. Today the guide backs up by copying the data directory with the server stopped, or with `pg_dump` beside it ([installation](../guides/installation.md#backing-up)).

The choices were to invalidate everything on restore and let administrators check revocations again by hand from an audit that was itself restored, or to keep revocations somewhere the backup does not hold. The owner chose the second.

## Decision

1. **A journal outside the machine.** Each revocation, a share taken back, a Team Drive member removed, a member suspended, a browser approval revoked, an app's grant taken back, and the audit record with it, is written as it happens to a journal the deployment points at another volume, syslog or an S3-compatible bucket. Entries are append-only, signed with a key kept with the deployment's secrets, and numbered, so a gap shows.
2. **A restore starts held.** The restored server starts with outside deliveries, mail and flows waiting and nobody able to sign in; the session key is changed, so every session, app token and browser approval is invalid.
3. **The journal is applied again.** Entries newer than the backup are applied in order before the hold is released; an entry that no longer applies (the file is not in the backup) is listed and passed over. An administrator sees what was applied and releases the hold.
4. **One backup command.** `open-workspace backup` takes the database, the originals, the collaboration content, the configuration and the sealed secret key as one consistent set while the server runs, records each part's hash and can encrypt the set; `backup verify` checks a set without restoring it.

## Consequences

- `platform/server-core` gets the journal's writer and its targets, `apps/cli` the backup and restore commands, `platform/database` a consistent online copy for SQLite (`VACUUM INTO`) beside `pg_dump`. Package EN3.
- The installation guide's section on backing up is rewritten around the command, with the journal's target as a required setting for an enterprise deployment.
- A deployment without a journal can still restore; it is told that revocations after the backup cannot be applied again and starts held all the same.
