---
name: admin-nextcloud
description: Connecting an organization's Nextcloud as a source of files - its address, what a Nextcloud on a private network needs from the deployment, and how each member connects their own account with an app password and mounts files read-only in Drive. For an administrator's agent; read it before setting the Nextcloud address.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Nextcloud as a source of files

Open Workspace {{version}}. Use this when an organization keeps files in its own Nextcloud and wants its people to open them from Drive. The organization sets one address; each member then connects their own Nextcloud account, and sees there exactly what that account sees. A file is mounted in the member's Drive without being copied: it reads only, is theirs alone, and cannot be shared, moved or changed from the workspace. Nothing is written back to Nextcloud.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:drive.source.list`: whether `nextcloud` is among the sources this workspace can mount from. Without it the connector is not installed: the deployment's features decide that.
- `capability:admin.setting.list` with scope `organization`: `setting:nextcloud.address`, its value and version.
- `capability:nextcloud.account.get`, as the administrator: whether the organization has an address and whether their own account is connected.
- Ask where the Nextcloud answers, such as `https://cloud.example.com`, and whether that address is on the public internet or only inside the company's network.

## Steps

1. **The address**: `capability:admin.setting.change` with `setting:nextcloud.address` and the version read. Changing it later leaves every member's connection bound to the old address: they connect again. Ask first if members are connected.
2. **A Nextcloud on a private network** is reached only where the deployment allows addresses on private networks: `setting:workspace.webhooks.privateAddresses`, the variable `WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES`, set on the server by its administrator and read at the next start. Loopback and link-local addresses are never reached.
3. **Each member connects their own account**, in Drive, with their Nextcloud login name and an app password made in Nextcloud. That is `capability:nextcloud.account.connect`, which is served over HTTP and the command line only and is the member's own: never run it for someone, and never ask for an app password here. The server signs in with it, asks Nextcloud whose it is, and keeps it sealed for that member.
4. Tell the administrator what members then do: browse with `capability:drive.source.browse` and mount a file with `capability:drive.source.mount`, both from Drive.

## Outside the workspace

In Nextcloud, each member: **Settings › Security › Devices & sessions**, create an app password for the workspace, and give it to the workspace themselves when Drive asks. Not the account's own password. Revoking it there ends the workspace's access at once.

On the server's machine, for a private Nextcloud: the variable of step 2, and the restart.

## Verify

- `capability:nextcloud.account.get` after the administrator connected their own account: the address set, and their account connected with its id and name there.
- `capability:drive.source.browse` with `provider` `nextcloud`, as the administrator: their top folder is listed.
- Say that you saw only the administrator's account, and that this connector has been tested against a stand-in, not yet a real Nextcloud server.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Connecting is refused: Nextcloud did not take the sign-in | The login name or the app password is wrong, or the app password was revoked: the member makes a new one |
| Nothing answers at the address | It is wrong, or the Nextcloud is on a private network and the deployment does not allow private addresses |
| A mounted file stops opening | The member disconnected, the app password was revoked, the address changed, or their account there no longer sees the file: they connect again or mount it again |
| A member cannot share or move a mounted file | As intended: a mounted file is theirs alone and read-only |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- `setting:nextcloud.address` changed with no `value` takes it away: members' mounted files stop opening; nothing changes in Nextcloud. Ask first.
- A member takes their own account off with `capability:nextcloud.account.disconnect`; the app password is revoked in Nextcloud, by them.
- A mounted entry is taken off with `capability:drive.source.unmount`; the file stays in Nextcloud.
