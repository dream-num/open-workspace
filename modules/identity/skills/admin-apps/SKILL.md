---
name: admin-apps
description: Deciding which apps and programs may act in an organization - trusting or blocking an app people gave access, allowing only trusted apps, how long people's grants to apps last, reading and taking back grants, service accounts with their credentials and what they are given, opening administration to programs, and the company's tools that sign people in with their workspace account. For an administrator's agent; read it before admitting an app or making a service account.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Apps, service accounts and what they may reach

Open Workspace {{version}}. Use this when an administrator asks which apps reach the organization, wants to admit or stop one, needs a program that works for the organization and for no person (a service account), or wants to see and take back what people granted. Three kinds of caller are not people at the page:

- **An app a person approved.** It acts as that person, narrowed by their grant: reading and writing as the grant says, administration only when it says `administer`. Every call asks again whether the grant stands, the person still belongs, and the organization allows the app.
- **A service account.** The organization's own caller: nobody's member, no session, only what it is given by name.
- **A sign-in app.** A tool of the company that signs members in with their workspace account over OpenID Connect and reaches nothing else.

What a person's own Workspace Agent may do is another matter: the skill `admin-agent-rules`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.client.list`: the apps the organization's people use, and those its administrators trusted or blocked, with how many people use each.
- `capability:identity.serviceaccount.list`: the service accounts, each with its name, purpose, who answers for it, scopes, state, its credentials without any secret, and when it last called.
- `capability:identity.ssoapp.list`: the sign-in apps, each with where it may return to and the details it may receive.
- `capability:admin.setting.list` with scope `organization` for `setting:identity.appAccess`, the `identity.grant` settings and `setting:workspace.mcpAdministration`.

## Steps

### Admitting or stopping an app

1. Find it in `capability:identity.client.list`. An app registers itself and appears once someone approved it; there is nothing to pre-register.
2. `capability:identity.client.policy` with its `id`, optional `policy` (`trusted`, `blocked`, or `null`), and optional `rules` (`audience` by `users`/`groups`/`departments`, `allowedToolsets`, `readOnly`, and `blockedSensitivityLabels`). A blocked app's calls stop at once for everyone who gave it access; narrowing `rules` applies immediately at OAuth consent, MCP tool listing, and runtime execution: ask first, and say how many people use it.
3. To allow only apps the administrators trust: `setting:identity.appAccess` to `trusted` (`any` lets people approve any app that is not blocked). Before changing it, list the apps in use that are not trusted: they stop working for their people with the change.

### How long grants last

When a person approves an app for named resources, the consent page offers durations: `setting:identity.grantDefault` (the first choice, `P30D` unless changed), `setting:identity.grantMaximum` (the longest bounded one, `P90D`), `setting:identity.grantUntilRevoked` (whether a grant without an end is offered, off). `setting:identity.grantAppRules` sets these per app, each entry as `<client id> <default> <maximum> <until revoked>`, such as `sales P1D P7D false`. The values are `once`, `P1D`, `P7D`, `P30D`, `P90D` and, where allowed, `until_revoked`.

### What administrators see of grants, and taking one back

1. `capability:identity.grant.list` with the `app`: its active grants in the organization, each with the person, the scopes and the times; continue with the last one's cursor.
2. `capability:identity.grant.item.list` with a `grant`: the resources that grant names, with when each ends or was revoked.
3. `capability:identity.grant.revoke` with the `grant` and `expectedWorkspace` ends one person's grant: its tokens stop at once and its tasks at their next step. Other people's grants and other organizations' stay. Ask first.

Administrators see who granted which app what and when; they do not see what the app read. That is in the audit log, by the app's name: `capability:admin.audit.list`.

### A service account

1. Ask for its name (what administrators and the audit will call it), what it is for, and which member answers for it (their id, from `capability:organization.member.list`).
2. Its credential is one of two:
   - **A key of the program's own** (Ed25519 or P-256). The administrator gives the public half as a JSON Web Key; a public key is not a secret. Then you may call `capability:identity.serviceaccount.create` with `name`, `purpose`, `responsible`, `scopes` and `publicKey`. A private key sent by mistake is refused and not kept: if one appears here, say so and do not repeat it.
   - **A secret the workspace makes.** Its answer shows the secret once. Do not call create or `capability:identity.serviceaccount.rotate` for it: the administrator creates the account in Admin › Security › App access control and copies the secret from there into the program's own store of secrets.
3. Scopes are `read` and `write`. `administer` counts only while `setting:workspace.mcpAdministration` is on, and never makes it an administrator of the deployment.
4. A new account reaches nothing. Give it a role by name, as a person would get one: `capability:drive.access.grant` on a file or folder with the subject `{ "kind": "user", "id": "<the account's id>" }` and the role; a shared drive takes it as a member. It is not among "everyone in the organization" and in no group. `capability:authorization.grant.list` with that subject reads back everything it was given.
5. The program signs in with the OAuth client credentials grant at `/workspace-api/oauth/token`, the account's id as `client_id`. Its access token lasts an hour, with no refresh token.

### Opening administration to programs

`setting:workspace.mcpAdministration` on lets apps a person gave `administer`, and service accounts given it, administer the organization: change its settings, its members and what apps may do. Off, the default, administrative capabilities are not offered to MCP clients at all, an administrator's own agent included. This widens what a leaked token can do: ask first, and say so.

### A tool that signs people in with their workspace account

1. Ask for the tool's name, the addresses it returns to after signing in and after signing out, and the details it needs: `profile`, `email`, `groups`.
2. A public tool (in a browser or on a device) keeps no secret: `capability:identity.ssoapp.create` with `kind` `public` answers its client id and no secret. A tool that runs on a server gets a client secret shown once: the administrator registers it in Admin › Apps › Web and mobile apps and copies the secret into the tool themselves. The same holds for `capability:identity.ssoapp.rotate`.
3. Give the tool the issuer (the origin of the workspace's address, with its discovery document at `/.well-known/openid-configuration`), the client id, and the scopes `openid` and the details.

## Outside the workspace

- **In the program that calls as a service account**: its key pair made and kept there, or the secret pasted into its own store of secrets from Admin; the token address `<the workspace's address>/workspace-api/oauth/token`.
- **In the company's tool** that signs people in: the issuer, the client id, the client secret from Admin, the return addresses exactly as registered.
- **In the app itself**, nothing: an app registers and asks its person by itself.

## Verify

- `capability:identity.client.list` shows the app's policy; `capability:identity.serviceaccount.list` the account as `active`, with a credential and, after its first call, when it last called.
- `capability:authorization.grant.list` for the account's subject names exactly what it was meant to reach, and nothing more.
- `capability:admin.audit.list` with `actor` the account's id shows its calls and every refusal; its sign-ins are recorded as `identity.serviceaccount.token`.
- You cannot run the program. Say that its first call is the administrator's to confirm.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| An app's calls are refused for everyone | It is blocked, or `setting:identity.appAccess` is `trusted` and it is not trusted |
| An app cannot administer although its person is an administrator | Its grant does not say `administer`, or `setting:workspace.mcpAdministration` is off for MCP |
| A service account's token request answers 429 with `Retry-After` | Too many wrong credentials in a row: attempts wait, the delay doubling up to 15 minutes. Check the credential in the program; do not retry in a loop |
| A service account is refused a file | It was not given a role there by name; what is shared with all members is not shared with it |
| `conflict` on update | It changed since it was read: read again |
| A sign-in app's sign-in is refused | A return address that differs from the registered one (compared exactly), or the tool was turned off |

## Undo

- `capability:identity.client.policy` with `null` takes a trust or a block back.
- `capability:identity.serviceaccount.update` with `state` `disabled` refuses the account at its next call and keeps its grants. `capability:identity.serviceaccount.revoke` ends its credentials and every token made with them at once. Ask before either. Rotation with an overlap (at most `setting:identity.credentialOverlapHours` hours, 24 unless changed) is done by the administrator in Admin, since it shows a new secret.
- `capability:drive.access.revoke` removes a role given to a service account on a file or folder.
- `capability:identity.ssoapp.update` turns a sign-in app off or narrows its details; `capability:identity.ssoapp.remove` removes it with what people allowed it. Ask first.
