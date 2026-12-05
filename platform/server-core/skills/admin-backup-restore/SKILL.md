---
name: admin-backup-restore
description: Backing up and restoring a workspace - the journal of revocations kept outside the machine, encrypted backup sets taken while the server runs and their check, restoring into an empty place, the hold a restored server starts in and its release, and the drill that restores apart. For an administrator's agent; read it before advising on a backup, and always before a restore.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Backup, restore and the drill

Open Workspace {{version}}. Use this when a deployment's administrator sets up backups, checks that they work, restores after a failure, or rehearses a restore. The commands run on the server's machine, as the service's account with the deployment's variables: you cannot run them. What you can do is read the journal's check and a restore's report, explain each step and what should be seen after it, and release the hold when the administrator says so. These are for the **deployment's administrators**.

A backup holds the state of its moment. A share taken back an hour later is not in it. So every revocation is also written, as it happens, to a journal outside the machine, and a restore takes that access away again.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:workspace.journal.check` reads the journal back and reports how many entries it has, the last one, and every gap, bad signature or broken chain. A journal that goes to syslog is reported as not readable here: it is checked at the collector.
- `capability:workspace.restore.get` answers the last restore of this deployment: whether the server is still held, which revocations it applied again and which it passed over and why, what it invalidated, and whether it was restored apart. `null` means it was never restored.
- `capability:admin.setting.list` with scope `deployment`: `setting:workspace.journal`, `setting:workspace.database`, `setting:workspace.storage`, `setting:workspace.mailBackupDir` (when an external mail archive directory is backed up alongside the workspace), and whether `setting:workspace.secretKey` is set.
- Ask where backup sets are kept, who holds the backup key, and when a restore was last rehearsed.

## Steps

### The journal of revocations

1. Choose a place that is not on the server's disks and set `WORKSPACE_JOURNAL` to it: a directory on another volume (`/mnt/journal`), a syslog collector (`syslog://logs.example.com:514`, or `syslog+tcp://…:601`), or a bucket (`s3://audit-bucket/workspace`, reached with the object store's settings; turn its object lock or versioning on).
2. Restart the server.
3. Take a share away from someone, then `capability:workspace.journal.check`: the entries counted, the last one's number and time, and no gap.

Without a journal a deployment can still be restored, and is told that revocations made after the backup cannot be applied again.

### Backing up while the server runs

1. The administrator makes a key for the backups and keeps it apart from them, in their own store of secrets (Outside the workspace, 1). You never see it.
2. On the machine: `open-workspace backup --to <a new directory> --key-file <the key's file> [--mail-dir <mail archive directory>]`. It prints the set's id, its time, its parts, whether it is encrypted, whether an external mail archive (`setting:workspace.mailBackupDir` / `--mail-dir`) was included and the journal's last entry. The set is one directory: the database, the files' originals (or the bucket's, with an object store), any configured external mail archive (`mail-archive/`), the configuration without anything that holds a secret, the sealed secret key in an encrypted set, and `manifest.json`, written last. A directory without a manifest is a backup that did not finish.
3. `open-workspace backup verify <the set> --key-file <the key's file>` answers `"ok": true` and `"opened": true`, with every part's hash. A part changed or missing is named and the command exits with 1.
4. Schedule both nightly, and copy the sets to another site. For PostgreSQL the machine needs its client tools (`pg_dump`, `pg_restore`) of the server's version or newer.

A cluster is backed up the same way from any machine that holds the stores: PostgreSQL and the object store together, in one set.

### Restoring

Ask first, every time: a restore replaces what people see with the state of the backup.

1. Stop the old server if it runs. Keep its journal where it is.
2. Make the place: an empty directory for `WORKSPACE_DATA` and, for PostgreSQL, a new empty database. The rest of the deployment's settings as they were.
3. `open-workspace restore <the set> --key-file <the key's file>`. A journal in syslog is exported from the collector to a file and given with `--journal <file>`. An unencrypted set needs the secret key as well. It prints its report and refuses a place that is not empty, a key that does not open the set, and a set of the other database.
4. Start the server. It starts **held**: everyone's session is gone and only the deployment's administrators can sign in; no browser is approved for protected files any more; every command but the release is refused with "held"; outside deliveries, mail and flows wait in their queues.
5. Read `capability:workspace.restore.get` with the administrator: what was applied again, and what was passed over and why. A step passed over because this version does not know how to apply it is for a person to check by hand. Do not suggest releasing before they read it.
6. When they say so: `capability:workspace.restore.release` with the restore's `id`. People may sign in again and what waited is delivered.

### The drill: restoring apart

At least every quarter, into a separate environment under another address:

1. Set `WORKSPACE_URL` to the drill's address. Give the restore command and the drill server their own data directory and empty database. For S3, use an empty bucket or an unused `WORKSPACE_S3_PREFIX` within the shared bucket.
2. `open-workspace restore <the set> --key-file <file> --journal <the journal> --apart --address <the drill's address>`.
3. Start it. Besides being held, a copy restored apart pauses every outside subscription and never writes the production journal.
4. Check people and their files, shares and shared drives; open a few files; time it. Releasing the hold lets the drill's people sign in; outside subscriptions stay paused.

## Outside the workspace

1. **On the server's machine**, the backup key: `openssl rand -base64 32 > /etc/workspace/backup.key` and `chmod 600` on it, then a copy in the company's store of secrets, apart from the backup sets. Without it an encrypted set cannot be opened.
2. **The secret key** (`WORKSPACE_SECRET_KEY`, or the data directory's `secret.key`) kept with the company's other secrets: without it the journal cannot be checked and an unencrypted set's secrets cannot be opened.
3. **Where the sets go**: storage at another site, and the schedule (a systemd timer or cron).
4. **For the journal**: the other volume, the syslog collector's retention, or the bucket with object lock.
5. **For PostgreSQL in a cluster**, beside the sets: its continuous archiving for recovery to a point in time, and versioning of the bucket.

## Verify

- `capability:workspace.journal.check`: every entry there, no gap, no bad signature.
- The output of `backup verify`, read to you by the administrator: ok and opened.
- After a restore: `capability:workspace.restore.get` with the hold released, and one of the deployment's administrators signed in.
- A backup is verified only by a restore. Say when the last drill was, or that none was done.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `backup` stops: `pg_dump` could not be started, or a version mismatch | Install PostgreSQL's client tools of the server's version or newer on that machine |
| `backup verify`: a part does not match its SHA-256 | The set was changed or damaged after it was written. Use another set, and check where it was copied to |
| `restore`: the directory or database is not empty | Restore into a new, empty one. A restore never mixes with an installation that is there |
| `restore`: the journal goes to syslog | Export the collector's `open-workspace` messages to a file and give it with `--journal` |
| The report or the check lists a gap or a bad signature | Entries are missing or were changed where the journal is kept. What is missing cannot be applied again: those shares are checked by hand before the release |
| People cannot sign in after a restore | The server is held. It is released by a deployment's administrator, not worked around |
| Every command answers "held" | The same. Only `capability:workspace.restore.release` is taken |
| No deliveries after the release where the worker runs apart | Each process looks again every 15 seconds |

## Undo

- A restore is not undone; the installation that failed is left untouched by it, since a restore goes into an empty place. Keep the old data directory and database until the restored one is released and checked.
- What a restore cannot take back: a copy already downloaded or printed, and a share taken back and given again after the backup, which is taken back again. It is given again after the release.
- The journal: unsetting `WORKSPACE_JOURNAL` stops writing it. Ask first, and say that later restores then cannot apply revocations again.
