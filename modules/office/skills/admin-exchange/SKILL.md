---
name: admin-exchange
description: Keeping Office import, export and collaboration running on a deployment - where documents are worked on (worker threads or the server's own thread) and how many threads, how collaboration runs across several machines, and what the Univer license allows there. For an administrator of the deployment's agent; read it before changing an exchange setting or adding a machine.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Office import, export and collaboration

Open Workspace {{version}}. Use this when opening, importing or exporting documents is slow or fails, when the server runs out of memory under many open documents, or before the deployment runs on more than one machine. The collaboration service applies people's changes to open documents and reads them for exports and conversions; it is the Univer server SDK, run inside the workspace's server. Runtime settings take effect at the next start. The deployment's page is Admin › Apps › Office import and export, shown to the deployment's administrators only. An organization has nothing to set here.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:exchange.collaboration.get` on the machine that answers: `mode` `one` (one machine alone), `several` (machines sharing their sessions through the bus) or `refused` (several machines, a license for one: the free tier's limits apply), `nodesLimit` (the nodes the Univer license allows; null for no limit) and `nodesStatus` (`normal`, or how far over the limit the deployment is).
- `capability:admin.setting.list` with scope `deployment` shows `setting:exchange.unitRuntime` and `setting:exchange.unitWorkers` with the values the environment set and that they take effect at the next start.
- `capability:exchange.license.status` reports each enrolled Office machine and its last heartbeat's license source, validity, node standing and loaded generation. An unreachable or unreported machine has unknown status.
- For several machines, read the cluster's state first (skill `admin-cluster`).

## Steps

1. **Where documents are worked on**, `setting:exchange.unitRuntime`, the variable `WORKSPACE_EXCHANGE_UNIT_RUNTIME`: `worker` (the default), each document worked on in a thread of its own so that a heavy one does not hold up the server; or `in-process`, in the server's own thread, which starts at once and uses less memory, for a small deployment.
2. **How many threads**, `setting:exchange.unitWorkers`, the variable `WORKSPACE_EXCHANGE_UNIT_WORKERS`: 0 (the default) lets the collaboration service choose from the processors and memory there are; a number up to 64 fixes it. Lower it on a machine short of memory.
3. The administrator of the server sets the variable on every machine and restarts them one at a time. You propose the value and why; you do not restart anything.
4. **More than one machine.** A signed-in deployment administrator chooses the ZIP archive (`license.txt` and `licenseKey.txt`) or JSON file issued by Univer under **Admin › Apps › Office import and export › Office server license**, then selects **Verify and save license**. The page runs `capability:exchange.license.configure` for `setting:exchange.clusterLicense`. A program never supplies these credentials. The encrypted pair is applied live across running processes without downtime (a node that started in single-node refused mode still needs one restart to attach multi-node pub/sub); explicit host credentials take priority.

## Outside the workspace

- On the server's machines: the two variables above, and the restart. You have only the administrator's word that they were set.
- The deployment's contract holder obtains an appropriate license from Univer. Only the administrator uploads it or supplies it through the host CLI.

## Verify

- `capability:exchange.collaboration.get` on each machine after its restart: the expected `mode`, and `nodesStatus` `normal`.
- `capability:admin.setting.list` with scope `deployment`: the new values.
- Open, import and export a document afterwards, or ask the administrator to. Say that you did not watch the machines' memory or threads yourself.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `mode` `refused` | Several machines and a license for one: collaboration falls back to the free tier's limits. Run one machine, or set a license that allows the nodes |
| `nodesStatus` `exceeded-warning` or `exceeded-offlineSoon` | More machines than the license allows: remove machines (skill `admin-cluster`) or extend the license before it stops |
| The server runs out of memory with many documents open | Too many threads for the machine: lower `setting:exchange.unitWorkers`, or use `in-process` on a small deployment |
| A changed value is not in effect | The machine was not restarted, or the variable was set on another machine |
| `forbidden` | The caller is not an administrator of the deployment |

## Undo

Restore the previous runtime variable and restart the affected processes. To roll back a managed license, the administrator uploads the previously issued license file, restarts each process and refreshes the node reports.
