---
name: admin-protected-files
description: Protecting shared drives, folders and files so that they open only in browsers an approver approved - choosing what to protect and who approves, approving and declining browsers, revoking a lost one, the organization's floors for sharing settings, and explaining why someone can or cannot open a file. For an administrator's agent; read it before protecting anything, since protected content is closed to programs and agents.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Protected files and approved browsers

Open Workspace {{version}}. Use this when an administrator wants some content, such as finance sheets, to open only from browsers the company approved, so that a stolen session opens nothing; when a browser waits for approval or was lost; and when someone asks why a person can or cannot open a file. Protection adds one condition to what sharing already allows: from an approved browser of this person, with a fresh proof of the browser's key. Who may read stays the sharing's answer.

Two things to say before anything else. Protected content is refused to every program, agent, model, index and preview in this release, you included: once a place is protected you cannot read it. And protecting, approving, declining and revoking are for people, over HTTP and the command line: they are not tools over MCP, whatever the organization opened. Where they are not among your tools, guide the administrator through Admin › Security › Protected files.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:authorization.protection.list`: the protected places the caller manages (for an administrator every protected shared drive, folder and file), each with who approves browsers, how often a browser verifies again and how long an approval lasts.
- `capability:authorization.approval.list`: the browsers waiting (`state` `pending`) and approved, each with its person, what it is, whether its key is hardware-bound and when it asked.
- `capability:admin.access.explain` with a person and a file: for open, change, download and share, whether it is allowed and every reason, the protection and the person's approved browsers among them. It reads no content.
- **Cross-app Access Review** (Admin › Security › Access review; requires `authorization.review.read` or organization-wide `audit.read`):
  - `capability:authorization.review.byPerson`: lists every resource across every app one person can reach (via direct grants, nested groups, department groups, dynamic groups, functional organization roles, target audiences, workspace members, and admin roles) with structured explanation chains.
  - Use `capability:authorization.review.resource` with a resource type and ID to inspect grants and the active members they reach. For supported resources, check each member’s effective actions, ownership and inherited sources. Review anonymous publication separately from signed-in access. Copying a Drive link does not grant access.
  - `capability:authorization.review.bySubject`: lists every grant given to a `group`, `organization.role`, `department`, or `admin.role` and every active person it grants access to.
  - `capability:authorization.review.export`: exports an access review by person or by subject as OWASP formula-neutralized CSV or structured JSON for compliance audits. Every review and export is audited.
- Protection needs a deployment with accounts: people verify with a security key or the device's lock (WebAuthn), which a workspace of one's own does not have.

## Steps

1. **Decide what to protect and who approves.** A shared drive, a folder or a file. Approvers are the organization's `administrators`, or also the shared drive's `managers`. Ask who will answer approval requests, and how fast: until a browser is approved, its person cannot open the content.
2. **Protect**: `capability:authorization.protection.set` with the `resource`, `approvers`, and where the defaults are not wanted `reverifyHours` (16: after that many hours a browser without a hardware-bound key verifies again), `approvalDays` (90) and `exportVerify` (on: every export asks for a check of its own). Ask first: from that moment everyone, the administrator included, opens the content only from an approved browser, and programs and agents not at all.
3. **People ask.** Each person opens a protected file in the browser they will use; the page makes a key in that browser, checks the person with their security key or device lock, and files a request. Nothing to do here but tell them.
4. **Approve or decline**: `capability:authorization.approval.approve` with the browser's `key` (its thumbprint, from the list) and the `user`, for all places it asked for or the `places` named; `capability:authorization.approval.decline` the same way. Read the request to the administrator first: the person, the browser's description, whether the key is in hardware. Approve only what they confirm they know.
5. **A lost or stolen browser**: `capability:authorization.approval.revoke` with `key` and `user`. An administrator revokes the browser altogether: every approval and bound credential of its key ends, and its open documents close within five seconds. Ask first unless the administrator already said it is lost. A person revokes their own from another browser after signing in again within `setting:identity.browserRevokeSignInMinutes` minutes (10); `capability:identity.browser.list` shows a person their own browsers.

### The organization's floors for sharing

Beside protection, an organization sets the lowest role a file's managers may allow for each thing, which files set lower are held to: `setting:authorization.minimum.collaborators_view` (seeing who has access), `setting:authorization.minimum.collaborators_invite` (adding people), `setting:authorization.minimum.copy`, `setting:authorization.minimum.take_out` (downloading, printing, exporting, making copies) and `setting:authorization.minimum.comment`, each `viewer`, `commenter`, `editor` or `manager`. `setting:authorization.shareWithMembers` says whether a file may be shared with every member at once. Raising a floor takes that ability from people who have it today: ask first.

### What an agent may use where others hear or read

An agent that speaks in a call or posts in a space uses a source only when every person present may read it, guests included; each source is asked about for each of them when the answer is given. A protected file is never such a source: a room is no approved browser. Three settings bound that check, each the organization's:

- `setting:authorization.audienceCandidates`: the most sources one answer is checked for, 40 unless changed. Sources beyond it are not used.
- `setting:authorization.audienceSeconds`: how long what was found for the people present is used again while nobody joins or leaves, 5 seconds at most. Set it to 0 to ask again every time. Who is present is read again for every answer whatever it is set to.
- `setting:authorization.audiencePeople`: the largest call or space checked person by person, 500 at most. With more people present the agent uses no source there. It can only be lowered.

Change one with `capability:admin.setting.change`. None of them shows who could not read a source: nothing does.

## Outside the workspace

- **Each person, at their own device**: a security key or a device lock (fingerprint, face, PIN) that the browser offers for WebAuthn. Without one a browser cannot ask.
- **The administrator, out of band**: confirming with the person that the browser asking is theirs before it is approved. Nothing in the request proves where the browser is.
- Nothing at a provider or in DNS.

## Verify

- `capability:authorization.protection.list` names the place with the setting chosen.
- `capability:authorization.approval.list` with `state` `approved` lists the browser, with its approval's end.
- `capability:admin.access.explain` for the person and a file there says open is allowed and names the approved browser, or says what still refuses.
- Only the person can confirm that the file opens. You cannot: say so.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A person is told their browser is not approved | No approval yet, it lapsed after its lifetime, or their membership changed. They ask again from the file |
| A browser is asked to verify again | The re-verification interval passed for a key that is not hardware-bound: expected |
| An export asks for a check each time | `exportVerify` is on for that place |
| An agent, a flow, a site's binding, a preview or the search finds nothing there | Protected content is refused to everything that is not an approved browser. It is the design, not a fault: do not look for a way around |
| After a restore from a backup nobody's browser is approved | A restore invalidates every approval, so that a browser revoked after the backup stays out. Each asks again and an approver approves again |
| `forbidden` | The caller approves for no such place: an administrator, or a shared drive's manager where managers approve |

## Undo

- `capability:authorization.protection.remove` takes protection off a place; approvals for it lapse with it. Ask first: its content then opens wherever sharing allows, for programs too.
- `capability:authorization.approval.revoke` ends one browser's approvals; the person may ask again.
- A floor changed with no `value` takes the default (`viewer`) again.
