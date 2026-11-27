---
name: admin-storage
description: Choosing and changing where the workspace keeps the bytes of files - the data directory or an S3-compatible object store, the bucket and its settings, copying an installation's files to S3, and moving its database from SQLite to PostgreSQL. For an administrator's agent; read it before advising on WORKSPACE_STORAGE, the WORKSPACE_S3_ variables or WORKSPACE_DATABASE.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Storage

Open Workspace {{version}}. Use this when a deployment's administrator asks where files are kept, wants them in an object store that several machines can share, or wants to move from SQLite to PostgreSQL. All of it is the **deployment's**: variables of the server set on its machine, and commands run there with the server stopped. You can read the state and explain the steps; you cannot do them, and nothing here is changed in Admin. Backups are the skill `admin-backup-restore`; several machines the skill `admin-cluster`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `deployment` shows, as the server started with them: `setting:workspace.storage` (`local` or `s3`), `setting:workspace.data`, `setting:workspace.s3.bucket`, `setting:workspace.s3.endpoint`, `setting:workspace.s3.region`, `setting:workspace.s3.prefix`, `setting:workspace.s3.pathStyle`, `setting:workspace.s3.accessKeyId`, `setting:workspace.database`, and for `setting:workspace.s3.secretAccessKey` and `setting:workspace.databaseUrl` only whether each is set.
- `capability:workspace.status.get` reports which parts of the server run and what each can do now.
- Ask how the deployment is backed up before anything moves (`admin-backup-restore`), and take a backup first.

## Steps

### Files in the data directory (the default)

`setting:workspace.storage` `local` (`WORKSPACE_STORAGE=local`) keeps file bytes under `setting:workspace.data` (`WORKSPACE_DATA`). Nothing to set up. It serves one machine: a cluster needs an object store.

### Files in an S3-compatible object store, on a new installation

1. The administrator makes a bucket for the deployment and a key pair that may read and write it (Outside the workspace, 1).
2. On the server's machine, before the first start: `setting:workspace.storage` `s3` (`WORKSPACE_STORAGE=s3`), `setting:workspace.s3.bucket` (`WORKSPACE_S3_BUCKET`; it must exist), `setting:workspace.s3.region` (`WORKSPACE_S3_REGION`, `us-east-1` unless said), for a store that is not Amazon S3 `setting:workspace.s3.endpoint` (`WORKSPACE_S3_ENDPOINT`, such as a SeaweedFS S3 address; the bucket is then addressed in the path unless `setting:workspace.s3.pathStyle`, `WORKSPACE_S3_FORCE_PATH_STYLE`, says otherwise), optionally `setting:workspace.s3.prefix` (`WORKSPACE_S3_PREFIX`) to share a bucket, and the pair `setting:workspace.s3.accessKeyId` and `setting:workspace.s3.secretAccessKey` (`WORKSPACE_S3_ACCESS_KEY_ID`, `WORKSPACE_S3_SECRET_ACCESS_KEY`), supplied together through the deployment's own secrets. Both left out, the AWS SDK's credential providers are used, such as a machine's role.
3. Start the server. Start and readiness both check that the store answers.

### Copying an existing installation's files to S3

Ask first: it changes where every file's bytes are read from.

1. Take a backup.
2. Stop the server and its workers.
3. With `WORKSPACE_DATA` pointing at the installation's data directory and the destination's `WORKSPACE_STORAGE=s3` and `WORKSPACE_S3_` variables set: `pnpm storage:move`. It copies the committed file bytes and the editors' files, reads each object back and compares its size and SHA-256 with the source. A different object under the same key stops it. After an interruption, run it again: it verifies what was copied and goes on.
4. Start the server on the object store. The source directory is left as it was.

### From SQLite to PostgreSQL

Ask first: there is no way back from PostgreSQL to SQLite.

1. Take a backup. Start the server of the release you move with once on the SQLite data, and stop it.
2. Make an empty PostgreSQL database (Outside, 2).
3. With the server stopped: `pnpm db:move` with `WORKSPACE_DATA` and `WORKSPACE_DATABASE_URL` set. It copies the workspace's tables in one transaction and counts the rows on both sides; it changes nothing in the SQLite database, and refuses a database that already holds workspace data.
4. Start the server with `setting:workspace.database` `postgres` (`WORKSPACE_DATABASE=postgres`), the same `setting:workspace.databaseUrl` (`WORKSPACE_DATABASE_URL`) and the same `WORKSPACE_DATA`.
5. On PostgreSQL, only where the administrator has a reason: `setting:workspace.databasePool` (`WORKSPACE_DATABASE_POOL`, 10 connections a process), `setting:workspace.databaseFailoverWait` (`WORKSPACE_DATABASE_FAILOVER_WAIT`, 60 seconds a call waits for the primary while it fails over), and `setting:workspace.databaseReplicaUrl` (`WORKSPACE_DATABASE_REPLICA_URL`), a read replica for reports and other reads that may be a little late. The replica's address holds a password too, and goes into the deployment's secrets.

The database's address holds a password: it goes into the deployment's secrets, typed there by the administrator, never here.

## Outside the workspace

1. **At the object store** (the cloud's console, or the store's own tools): a bucket for this deployment alone, or a prefix of its own in a shared one; a key pair limited to that bucket; for backups and the journal, versioning or object lock where the store has them. The access key id may be named; the secret access key goes straight into the server's secrets.
2. **At PostgreSQL**: an empty database and a role that owns it, such as `CREATE DATABASE workspace OWNER workspace;`.
3. **On the server's machine**: the variables, stopping and starting, and the two commands. In a copy of the repository the variables are read from `.env.local`.

## Verify

- `capability:admin.setting.list` with scope `deployment` after the restart: `setting:workspace.storage` and the bucket as intended, the secret reported as set.
- The server's readiness address, `/workspace-api/ready`, answers `{"ready":true}`; when the store does not answer it says "The file storage does not answer." The administrator asks it from the machine.
- A file uploaded and opened again after the change. Ask the administrator to do it, and say if nobody did.
- The move's own output: every object compared, and for the database the rows counted on both sides. You do not see a terminal: have the administrator read you the last lines, without any address that holds a password.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| The server does not start with `s3` | The bucket does not exist, the key pair may not reach it, or the endpoint is wrong: its start says which. Uploads, downloads and conversions fail with `unavailable` while the store is away; editing goes on |
| `pnpm storage:move` stops at a key | A different object is under the same key in the bucket: the bucket or prefix is not this deployment's own. Use an empty prefix |
| `pnpm db:move` refuses the database | It already holds workspace data. Move into a new, empty one |
| `pnpm db:move` refuses the data directory | It holds documents edited together that the command cannot move yet: it says so. Stop, and keep SQLite |
| Files are missing after returning to the directory | New writes went to S3 meanwhile. Restore the database and the bytes together from one backup |

## Undo

- Back to the directory after `storage:move`: possible only while nothing was written on S3, by starting with `WORKSPACE_STORAGE=local` again. After new writes, restore the database and the bytes together from the same backup point.
- From PostgreSQL to SQLite: there is none. The SQLite files `db:move` read are untouched and still hold the state of the move.
