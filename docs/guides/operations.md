# Running a workspace alone: backing up, restoring, and why someone can or cannot

For the IT team that runs a workspace server for its company (ENT-040 to ENT-045, [decision 0045](../decisions/0045-restore-keeps-revocations.md)). Each section is a list of steps to follow on the server's machine, with what you should see after each. Installing and upgrading are in [installation.md](installation.md), signing in with the company's provider in [accounts.md](accounts.md).

`open-workspace` is the installed command ([apps/server](../../apps/server/README.md)); in a copy of the repository the same commands are `pnpm cli <command>`. The backup and restore commands read the deployment's settings from the environment, as the server does: run them as the service's account, with the same `WORKSPACE_DATA`, `WORKSPACE_DATABASE`, `WORKSPACE_DATABASE_URL`, `WORKSPACE_STORAGE`, `WORKSPACE_S3_*`, `WORKSPACE_SECRET_KEY` and `WORKSPACE_JOURNAL` (for example with `set -a; . /etc/workspace/production.env; set +a`).

Every step here was written for SQLite and PostgreSQL alike; where the two differ, it says so. The tests that follow these steps are `apps/cli/src/operations.test.ts` (the commands, on SQLite), `platform/database/src/operations.test.ts` and `apps/api/src/operations.test.ts` (backup, restore and the hold, on both databases), and `tests/operations.spec.ts` (the Admin pages).

## 1. Keep a journal of revocations outside the machine

A backup holds the state of its moment. A share taken back an hour later is not in it, and nothing restored from it can know. So every revocation (a share taken back, a member removed from a shared drive, a member suspended or removed, an app's grant taken back, a browser's approval revoked) is also written, as it happens, with the audit record of the call that made it, to a place that is not on the server's disks. A restore reads it and takes that access away again.

1. Choose the place and set `WORKSPACE_JOURNAL` to it:
   - a directory on another volume, such as an NFS mount: `WORKSPACE_JOURNAL=/mnt/journal`. The server appends to `journal.jsonl` in it and flushes each entry to the disk;
   - your syslog collector: `WORKSPACE_JOURNAL=syslog://logs.example.com:514` over UDP, or `syslog+tcp://logs.example.com:601`. Entries are RFC 5424 messages of the `authpriv` facility from `open-workspace`, tagged `journal`; keep them where the collector keeps security logs;
   - an S3-compatible bucket: `WORKSPACE_JOURNAL=s3://audit-bucket/workspace`. The bucket is reached with the object store's settings (`WORKSPACE_STORAGE=s3` and its `WORKSPACE_S3_*`), one object per entry under `<prefix>/journal/`. Turn the bucket's object lock or versioning on, so that nobody can take an entry away.
2. Restart the server.
3. Check it: take a share away from someone, then open **Admin › Reporting › Backup and restore**, or run `open-workspace workspace journal check` signed in as one of the deployment's administrators. You should see the entries counted, the last one's number and time, and "Every entry is there". With syslog, look for the message at the collector instead.

Entries are numbered 1, 2, 3, … and each is signed with a key derived from the deployment's secret key and names the signature of the entry before it. A missing number, an entry changed or one from another deployment is reported by the check and by a restore. Keep `WORKSPACE_SECRET_KEY` (or the data directory's `secret.key`) with your other secrets: without it the journal cannot be checked.

A deployment without a journal can still be restored; it is told that revocations made after the backup cannot be applied again.

## 2. Back up while the server runs

1. Make a key for your backups and keep it apart from them, in your own store of secrets:

   ```sh
   openssl rand -base64 32 > /etc/workspace/backup.key
   chmod 600 /etc/workspace/backup.key
   ```

2. Run, while the server runs:

   ```sh
   open-workspace backup --to /mnt/backups/workspace-$(date +%Y%m%d-%H%M) --key-file /etc/workspace/backup.key
   ```

   It prints the set's id, the time it was taken, how many parts it holds, whether it is encrypted and the journal's last entry, then notes about what it left out. The set is one directory:
   - `database/`: SQLite's `workspace.sqlite` and `collaboration.sqlite`, copied with `VACUUM INTO`, which gives a consistent copy while the server writes; or PostgreSQL's `workspace.dump`, made by `pg_dump` from one snapshot. For PostgreSQL install its client tools (`pg_dump`, `pg_restore`) of the server's version or newer;
   - `data/`: the originals of files and everything else in the data directory (brand images, extensions, the license file), copied after the database so that every original the copy names is there. With `WORKSPACE_STORAGE=s3`, `objects/` holds the bucket's originals and the collaboration files instead;
   - `configuration/`: the deployment file and the `WORKSPACE_` variables, without those that hold a secret (passwords, client secrets, access keys, the database's address): keep those in your own store of secrets;
   - `secret.key.sealed`: the deployment's secret key, only in an encrypted set;
   - `manifest.json`, written last: each part's size and SHA-256. A directory without it is a backup that did not finish.

   With `--key-file`, every part is encrypted with AES-256-GCM under a key derived from yours, and the manifest is sealed. Without it the set is not encrypted and holds no secret key: then keep the secret key apart, and give it to the restore.
3. Check the set, here or wherever you copied it:

   ```sh
   open-workspace backup verify /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key
   ```

   It answers `"ok": true` and `"opened": true` with every part's hash and, with the key, every part opened. A part changed or missing is named, and the command exits with 1.
4. Schedule it, for example nightly with a systemd timer or cron running the two commands above, and copy the sets to another site.

The server keeps running throughout, and people keep working. A file uploaded while the copy runs may be in the set without being in its database; it is ignored after a restore.

## 3. Restore

Restore into an empty data directory and, for PostgreSQL, an empty database, so that nothing of the installation that failed mixes in.

1. Stop the old server if it still runs. Keep its journal where it is.
2. Make the place: an empty directory for `WORKSPACE_DATA` and, for PostgreSQL, a new empty database (`CREATE DATABASE workspace_restored OWNER workspace;`) for `WORKSPACE_DATABASE_URL`. Set the rest of the deployment's settings as they were.
3. Restore:

   ```sh
   open-workspace restore /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key
   ```

   - The journal is read from `WORKSPACE_JOURNAL` when it is a directory or a bucket. When it is syslog, export the collector's messages of `open-workspace` to a file and add `--journal /tmp/journal.log`.
   - An unencrypted set needs the secret key: `WORKSPACE_SECRET_KEY`, or `--secret-key-file <file>`.

   It prints its report: the backup it came from, the journal's entries newer than the backup that it applied again (each with what it did), those it passed over and why (what the backup does not hold, or what the restore takes away from everyone anyway), problems found in the journal, and how many sessions, sign-ins under way, apps' codes and tokens and embedded editors' sessions it invalidated. It refuses a directory or database that is not empty, a key that does not open the set, and a set of the other database (restore it into its own kind, then use `pnpm db:move`).
4. Start the server. It says in its log that it is held. While it is held:
   - everyone's session is gone and only the deployment's administrators can sign in again;
   - nothing changes: every command but the release is refused with "held";
   - outside deliveries, mail and flows wait in their queues.
5. Sign in as one of the deployment's administrators and open **Admin › Reporting › Backup and restore**. Read what was applied again and what was passed over. A step passed over with "This version does not know how to apply it" is for you to check by hand. Then choose **Release the hold**, or run `open-workspace workspace restore release --id <the restore's id>`. People may sign in again, and what waited is delivered.

What the restore cannot undo: a copy of a file already downloaded or printed stays where it went (ENT-013), and a share taken back and given again after the backup is taken back again; give it again after the release.

## 4. Restore apart, for a drill

A drill restores the latest backup into a separate environment, under another address, without touching any of the company's systems.

1. On another machine, or with another data directory and database, set `WORKSPACE_URL` to the drill's address and leave the company's identity provider settings as they are, or point them at a test client.
2. Restore with `--apart`:

   ```sh
   open-workspace restore /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key --journal /mnt/journal --apart --address https://drill.workspace.example.com
   ```

3. Start the server. Besides being held, a copy restored apart pauses every outside subscription (their owners would have to resume each one), and never writes the production journal, even with `WORKSPACE_JOURNAL` set.
4. Check what you came to check: people and their files, shares, shared drives. Release the hold to let people of the drill sign in; outside subscriptions stay paused.

## 5. Why someone can or cannot open a file

1. Open **Admin › Security › Why can or cannot** as one of the organization's administrators.
2. Choose the person and paste the file's link or id, then choose **Explain**.
3. For each of open, change, download and share you see whether it is allowed and every reason: whether they are an active member and as what; their role on the file and where it comes from (owner, shared directly, through a group, with everyone in the organization, from a folder or the shared drive); the setting of the file or the organization's policy that draws the line, and where it is set; the file's protection and the person's approved browsers, where the deployment has them; and every time access to the file was taken away, by whom.

From the command line, signed in with `open-workspace login --scope "read write administer"`:

```sh
open-workspace admin access explain --user grace --file 5Kp2…
```

It answers the same, as JSON. Nothing of the file's content is read for it.

## 6. Troubleshooting

| What you see | What it means, and what to do |
| --- | --- |
| `backup` stops with "pg_dump could not be started" or a version mismatch | Install PostgreSQL's client tools of the server's version or newer on the machine that runs the backup |
| `backup verify` says a part does not match its SHA-256 | The set was changed or damaged after it was written: use another set, and check the storage it was copied to |
| `restore` says the directory or database is not empty | Restore into a new, empty one; a restore never mixes with an installation that is there |
| `restore` says the journal goes to syslog | Export the collector's `open-workspace` messages to a file and give it with `--journal` |
| The report lists a gap or a bad signature in the journal | Entries are missing or were changed where the journal is kept. Check that place; what is missing cannot be applied again, so check those shares by hand before releasing |
| People cannot sign in after a restore | The server is held: release it in Admin › Reporting › Backup and restore |
| No deliveries after the release on a deployment whose worker runs apart | Each process looks again every 15 seconds; a worker started with `WORKSPACE_WORKER=only` starts its work then |
| Someone cannot open a file they should | Ask **Why can or cannot**: it names the rule that refuses |
