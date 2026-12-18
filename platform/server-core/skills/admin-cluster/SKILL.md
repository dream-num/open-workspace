---
name: admin-cluster
description: Running the workspace on several machines - turning a one-machine installation into a cluster's first machine, the shared PostgreSQL, object store and bus, join tokens and joining, the roster, draining and removing a machine, and upgrading one machine at a time. For an administrator's agent; read it before advising on cluster enable, join, leave, node removal or upgrade.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The cluster

Open Workspace {{version}}. Use this when one machine is no longer enough, when a machine is added or taken away, and when the cluster is upgraded. Every installation is already a cluster of one. A cluster of several needs three stores every machine shares: PostgreSQL, an S3-compatible object store, and a Redis bus (tested with Redis 7.2, also compatible with Valkey 7.2 or later). A machine runs the roles it was given: `api`, `collab`, `worker`, or `gateway` alone.

This is for the **deployment's administrators**. Almost every step is a command on a machine, which you cannot run; you read the roster, explain the step and what should be seen after it, and check afterwards.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:workspace.cluster.get`: the cluster's id, the version and features every machine must have, the fingerprint of its certificate authority, whether its stores can be shared, and every machine of the roster with its roles, address, version, state, load and last heartbeat.
- `capability:workspace.cluster.token.list`: the join tokens, newest first, each with its roles, maker, expiry and uses left. Never the tokens themselves.
- `capability:admin.setting.list` with scope `deployment`: `setting:workspace.database`, `setting:workspace.storage`, `setting:workspace.roles`, `setting:workspace.drainSeconds`, and whether `setting:workspace.bus` is set.
- For Chat, leave `setting:workspace.chatWriters` and `setting:workspace.chatWriterNode` unset on gateways for rotation. To test conversation affinity, set the same preferred API count on each gateway. To prefer a node near the database primary, use its roster ID on every gateway. The default with a preferred node is one writer. Other ready APIs can take over. Recheck placement if the primary moves.
- With a shared bus and a ready live pool, `setting:workspace.liveDedicated` on gateways and APIs prevents new live connections from falling back to API during an outage. Disable it on APIs first to restore fallback.
- Check `setting:workspace.chatBatchReads` on APIs for optional PostgreSQL read mark batching. Enable `setting:workspace.liveDirect` for recipient channels only after every process has upgraded, and disable it before downgrading. Compare acknowledgements, missed sends and delivery latency under the same load before keeping any option.
- On API machines, check `setting:workspace.liveRouter` for the optional subscription index. An empty value uses the built-in scan. A single process needs neither the artifact nor a separate bus.
- Before enabling or upgrading: a backup, verified (`admin-backup-restore`).

## Steps

### Turning one machine into a cluster's first

Ask first: it moves the database and every file's bytes to other stores.

1. The administrator prepares the three stores (Outside the workspace, 1). Their addresses hold passwords: they are typed on the machine, never here.
2. A check that changes nothing, on the machine with the server stopped: `ows cluster enable --database postgres://… --objects s3://… --bus redis://… --check`. It checks that the three answer, that the database holds no other workspace, that nothing kept on this machine cannot move, and that the machine's environment does not set other stores itself.
3. The same without `--check` moves SQLite to PostgreSQL and the bytes to the object store, and makes this machine the cluster's first. The stores' settings go into the machine's node file under the data directory, readable by its user alone.
4. Start the server. `capability:workspace.cluster.get` then says the stores can be shared and lists this machine.

Do not call `capability:workspace.cluster.enable` with `database`, `objects` or `bus`: those addresses hold credentials. You may call it with `check` true and none of them where the installation is on PostgreSQL, an object store and a bus already, to read the checks.

### Adding a machine

1. A token for the roles the machine will run. It is shown once and is a secret: the administrator makes it in Admin › Account › Cluster, or on a machine of the cluster with `ows token create --roles api --expires 1h`. Do not call `capability:workspace.cluster.token.create`: its answer would carry the token here.
2. On the new machine: `npm install -g @open-workspace/server`, then `ows join <the workspace's address> --token <the token> --roles <roles> --address <host:port where the others reach it>`, then `ows service install`. Joining checks the cluster's certificate authority against the fingerprint in the token, gets the machine a certificate, and gives it only the configuration its roles need.
3. Within ten seconds the gateway sends it requests; a company's own balancer is written from the roster with `ows lb nginx --out … --watch`. People stay signed in: sessions are in the database.
4. `capability:workspace.cluster.get` lists it with its roles, the cluster's version and a fresh heartbeat. A machine of another version or without the cluster's features is refused with the reason.

### Draining and removing a machine

- To take a machine away in order: `ows leave` on it. It stops taking new requests, lets those under way and the tasks in hand finish within `setting:workspace.drainSeconds` seconds (30 unless changed), gives the rest back to the queues, and leaves the roster.
- A machine that is gone or must be cut off now: `capability:workspace.cluster.node.remove` with its `id` from the roster, or `ows node remove <id>`. Its certificate is revoked, the others refuse it at once, the tasks it held go back to the queues, and it stops at its next heartbeat. To come back it joins again with a new token. Ask first, and name the machine.
- A token that should no longer be used: `capability:workspace.cluster.token.revoke`. Machines that joined with it stay.

### Upgrading, one machine at a time

1. Read the release notes for a step that asks for something first. Take a backup.
2. `ows upgrade check` on the first machine asks whether it is its turn without upgrading: every other machine heard from within 30 seconds, none leaving, none with a process stopping, each that serves `api` or `collab` serving.
3. `ows upgrade` on that machine, as root with the deployment's variables. It takes the upgrade's turn, installs the new release beside the old one, restarts the service, which drains first, and waits until the machine is back in the roster with the new release.
4. The same on the next machine, and so on. Two releases run side by side for a while; never three.
5. When the last machine that holds the stores runs the new release, the cluster's own release becomes it: `capability:workspace.cluster.get` says so, and a machine that joins from then on runs it.

`--force` upgrades a machine without waiting for its turn. It is for a machine that must be fixed now, knowing two may be away at once: suggest it only when the administrator asks, and say that.

## Outside the workspace

1. **The three stores**, made by the company's own means:
   - PostgreSQL: an empty database and a role that owns it; for a company, a primary with a standby.
   - An S3-compatible object store: a bucket for this deployment and a key pair limited to it.
   - Use an operator-provided Redis endpoint or a compatible Valkey deployment. All machines must reach it. Use `rediss://` for TLS and separate Redis Cluster seed addresses with commas. The bus holds no authoritative data and needs no backup.
2. **The network**: every machine reaches the three stores and the other machines' control listeners (port 3011 unless said); people reach only the gateway or the company's load balancer, over TLS.
3. **On each machine**: the installed command, the service, and the token pasted into `ows join` by the administrator.

## Optional live routing

For many connections with sparse subscriptions, an operator can put the matching release's trusted `ows_live.wasm` on each API host, set `WORKSPACE_LIVE_ROUTER` to its absolute path and restart those hosts one at a time. Check startup and live delivery after each restart. If startup rejects the file or the workload regresses, unset the variable and restart. Keep the shared bus configuration unchanged.

## Verify

- `capability:workspace.cluster.get`: every machine expected is in the roster, with the same version, a heartbeat within seconds, and the roles meant.
- `ows status` on any machine lists each machine's release.
- After adding or removing: requests still answered (the administrator opens the workspace), and the queues not growing: `capability:admin.queue.list` shows each queue's tasks by state.
- You see the roster, not the machines. Say which commands' results you only heard about.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `cluster enable --check` names a store that does not answer, or a database that holds another workspace | Fix the store, or use an empty database. Nothing was changed |
| A join is refused | The token is used, expired or for other roles; or the machine runs another version or lacks the cluster's features. The refusal says which, and is in the audit log. A used token is replaced, not reused |
| A machine is in the roster with an old heartbeat | It is silent: stopped, cut off, or its certificate revoked. Its tasks go to others once their leases lapse. Remove it if it is gone for good |
| `upgrade` says a machine is away | Another machine restarts, leaves or is silent. Wait for it, or remove one that is gone for good |
| `upgrade` waits for another machine's turn that nobody is upgrading | That upgrade stopped without letting its turn go: it lapses within 15 seconds of its last renewal, and the one waiting takes over |
| A machine does not start, saying three releases would run | Bring the machines of the oldest release to one of the others first |
| New editing sessions are refused with a retryable 503 | The bus does not answer. Nothing committed is lost; it resumes when the bus is back |
| Uploads and downloads fail with `unavailable` | The object store does not answer; editing goes on |

## Undo

- A machine added is taken away with `ows leave`.
- A machine removed joins again with a new token.
- Enabling the cluster is not undone by a command: there is no way back from PostgreSQL to SQLite. The backup taken before it is the way back.
- An upgrade: the workspace's documents describe no command that rolls one back. The backup taken before it is the way back; say so rather than improvise.
