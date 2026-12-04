---
name: admin-chat
description: Setting up the workspace's own Chat for an organization - its Matrix homeserver (Tuwunel) and the login key, issuer and audience it checks, guests, history for new members, retention, the rate of messages, voice messages and the text in notifications, and the administrators' acts on conversations without reading them. For an administrator's agent; read it before changing a chat setting. Slack, Feishu and Lark are other skills.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The workspace's Chat

Open Workspace {{version}}. Use this when an organization's Chat says it is not set up, when it is set up for the first time, or when an administrator wants to change what guests may do, what new members read of the past, or how long messages are kept. Chat runs where the organization has a Matrix homeserver (Tuwunel) of its own, reachable from the workspace's server only: people never sign in to it themselves, the workspace logs them in with a key the homeserver checks. Outside chat platforms (Slack, Feishu, Lark) are the skills `admin-slack` and `admin-feishu-lark`; this one is Chat's own settings, in Admin › Apps › Chat, and its overview, in Admin › Apps › Google Chat.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:chat.admin.overview.get`: whether the message server is set and answers, which server and version, how many conversations and messages it holds, and when the last backup was made.
- `capability:admin.setting.list` with scope `organization` for every `chat.` setting: its value in effect, where it comes from, its lock and its version; the key only as set or not.
- Ask whether the homeserver exists. The deployment can run one beside the workspace with the optional Chat profile of its Compose files (`docs/guides/installation.md`, "To run Chat alongside this deployment"), on a private network; or the company already runs one that supports the same access.

## Steps

1. **The homeserver**, with the administrator who runs it:
   - `setting:chat.matrix.url`: its address as the workspace's server reaches it, on the private network.
   - `setting:chat.matrix.jwtKey`: the key of the homeserver's `[global.jwt]` section. It is a secret: the administrator types it into Admin › Apps › Chat › **Message server key**, the same value the homeserver is configured with. Go on when `capability:admin.setting.list` says it is set.
   - `setting:chat.matrix.jwtIssuer` (`open-workspace`) and `setting:chat.matrix.jwtAudience` (`open-workspace-chat`): change them only to match a homeserver configured with other values.
   Then read `capability:chat.admin.overview.get` again.
2. **Guests**: `setting:chat.guests.allowed` (turned off, every guest loses Chat at once; ask first), `setting:chat.guests.whoMayAdd` (nobody, a space's managers, or its members), `setting:chat.guests.domains` (the domains guests may come from; empty, any the organization admits), `setting:chat.guests.directMessages`, `setting:chat.guests.createSpaces` (off by default) and `setting:chat.guests.fileRole` (the most a guest gets on a file shared with a conversation; `viewer` by default).
3. **History for whoever is added later**: `setting:chat.history.mode` (nothing, the last messages, or all), `setting:chat.history.count`, `setting:chat.history.maxCount` and `setting:chat.history.locked`; for guests `setting:chat.history.guestMode` (nothing by default), `setting:chat.history.guestCount`, `setting:chat.history.guestMaxCount` and `setting:chat.history.guestLocked`.
4. **Keeping messages**: `setting:chat.retention.directDays` and `setting:chat.retention.spaceDays`, 0 to keep them. A number removes older messages for everyone: it deletes data, so ask first, say how many days and that it cannot be undone.
5. **The rest**: `setting:chat.messages.perMinute` (60 a person), `setting:chat.voiceMessages` (their transcripts need a speech model for the use `chat.voiceMessage`, skill `admin-models`), and `setting:chat.notifications.text` (off, a notification says only who wrote where).
6. **Agents for spaces**: `setting:chat.agents.allowed` (turned off, no manager appoints an agent to a space; one already appointed is stopped with `capability:chat.agent.stop`, which an administrator may call for any space), `setting:chat.agents.managedMode` (turned off, a space's agent acts only when a member mentions it and never by itself). How long an appointment lasts follows the organization's grants: `setting:identity.grantMaximum` is the longest, counted from when it is made or renewed, and `setting:identity.grantUntilRevoked` lets it last until someone stops it; otherwise it lasts 90 days and its appointer renews it. The organization's own agent can be appointed only in a space it was given: see "Approve an organization's announcements" below. In managed mode an agent waits `setting:chat.agents.waitSeconds` (120) for people to answer, and posts by itself at most `setting:chat.agents.perHour` (6) and `setting:chat.agents.perDay` (30) times in a space and `setting:chat.agents.perThread` (1) time in a thread before a person writes there again; past a limit it stays quiet and tells its appointer and the managers. Its answers use the knowledge module's answers (skill `admin-models` for the model, feature `knowledge.answers`). Its summaries are Chat's own model uses (skill `admin-models`): a member's private catch-up on unread messages is the feature `chat.catchUp`, and its digests and threads' conclusions the feature `chat.spaceSummaries`. A space's managers set a daily or weekly digest with `capability:chat.digest.set`; it is made at `setting:chat.agents.digestTime` (09:00) in the organization's time zone, the weekly one on `setting:chat.agents.digestWeekday` (1, Monday), posted only in managed mode and otherwise sent in private to the members who asked for it. In managed mode a thread quiet for `setting:chat.agents.quietDays` (3) days with at least `setting:chat.agents.quietReplies` (10) replies is taken as closed and the agent posts its conclusion. With the `todos` duty (model use `chat.spaceTodos`), it spots commitments in managed mode (or when mentioned), proposes them to their owner without writing to the space's board until confirmed, reminds once before due and once when overdue (at `setting:chat.agents.todoDueDayTime`, 09:00, when a due date has no time), and posts a weekly list of open items at `setting:chat.agents.todoWeeklyTime` (09:00) on `setting:chat.agents.todoWeeklyWeekday` (1, Monday) in the organization's time zone when any are open. Members who join a space within `setting:chat.agents.welcomeBatchSeconds` (600, 10 minutes) are welcomed together in one message with the space's written rules. Members who have neither read nor posted for `setting:chat.agents.inactiveDays` (90) days are proposed to managers for review (`capability:chat.inactive.list`, `capability:chat.inactive.scan`, `capability:chat.inactive.decide`); the agent never removes members itself.
6. **A conversation without its managers**: `capability:chat.admin.conversation.list` lists conversations with their members and roles and never their messages; `capability:chat.admin.manager.add` gives a space a manager from its members who are not guests; `capability:chat.admin.member.remove` removes someone from a space or group conversation: ask first, naming the person and the conversation.

**File copies to outside Chat targets.** Use `capability:identity.platform.target.list` to resolve the target name and verify that its app can receive files. Read the current organization values before changing `setting:chat.forward.copyTargets` (target ids, or `*` for every eligible target) and `setting:chat.forward.maxCopyBytes` (maximum per file, in bytes). An empty list or zero limit keeps attachments as Drive links. Check the reviewed source and destination and keep a signed webhook link-only. An existing Slack installation needs the `files:write` scope and reinstallation before it can accept private file uploads.

## Outside the workspace

- **The homeserver**, run by the deployment's administrator: Tuwunel with a `[global.jwt]` section whose key, issuer and audience are the three settings above, listening only on the network the workspace's server is on. With the Compose profile, the key is the deployment's private configuration, made with a random secret generator; it is the same value the administrator types into Admin. You never see it.
- **Backups**: the workspace's data, its database and the homeserver's data are backed up at the same stopped point (skill `admin-backup-restore`).

## Verify

- `capability:chat.admin.overview.get`: the server set and answering, with its version, and the counts.
- A message between two people is the only full test: ask the administrator to send one. You cannot read it, and should not.
- Say that you did not see the homeserver's configuration, only whether it answers.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Chat says it is not set up | `setting:chat.matrix.url` is not set |
| The overview says the server does not answer | The address is wrong or not reachable from the workspace's server, or the homeserver is down: the administrator who runs it checks |
| People cannot sign in to Chat while the server answers | The key, the issuer or the audience differs from the homeserver's `[global.jwt]`: the administrator compares the two and types the key again |
| A guest cannot be added | Guests are off, their domain is not in `setting:chat.guests.domains`, or `setting:chat.guests.whoMayAdd` leaves the person out |
| A setting is refused as locked | A level above locked it, with its reason |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A setting changed with no `value` takes the default or the level above again; `capability:admin.setting.history` has the value before.
- A member removed can be added again by the conversation's managers. Messages removed by retention and a space deleted with `capability:chat.admin.conversation.delete` (its messages, for everyone) cannot be brought back. Ask first. Files sent in a deleted space stay in their owners' Drives.

**Standing forwarding.** List `capability:chat.forwardrule.supervise` for this organization. Stop ongoing forwarding with `capability:chat.forwardrule.pause` or remove it with `capability:chat.forwardrule.remove` using its observed version. Inspect `setting:chat.forward.outsideScope`, `setting:chat.forward.roomsWithGuests` and `setting:chat.forward.allowedDestinations` before changing the organization policy. A pair in the destination list names the source Chat space and its fixed target, in that order. A space manager enables or resumes a rule in Chat. To inspect an app destination as a source member, use `capability:chat.forwardrule.members` with the conversation, rule and saved target IDs; pass the returned continuation only as that same viewer. A response without members means the roster is unknown.

**Department forwarding.** In Admin → Apps → Chat, choose a group conversation or space and the department it represents. For programs, read the current binding with `capability:chat.admin.conversation.list`. Call `capability:chat.admin.department.set` with the conversation ID, the new organization group ID (or null to clear it), and its observed `expectedDepartment` (null when unbound). If the binding changed, read it again before deciding.

When `setting:chat.forward.outsideScope` is set to `groups`, use `setting:chat.forward.allowedDepartments` for the organization groups that may send outside. A room without an eligible binding cannot forward there. Adding or removing participants preserves its department. Clearing a binding or removing the group prevents pending forwards when they recheck before sending. Guest, destination and file-copy policies still apply.

## Approve an organization's announcements

Choose an active service account for the organization workflow. As an organization administrator who manages the target Chat space, grant the account permission with `capability:chat.announcement.publisher`, giving the space ID, the account ID and `enabled: true`. This grants announcement publishing only. Revoke it with `enabled: false` on the same space and account.

Start from the **Review a weekly space announcement** template in Flows. Replace the example goal in the Write step’s material, choose the destination space in the review step, and adjust the schedule. Use **Run for organization** to select the service account and appoint an active employee to review its tasks. Programs call `capability:automation.flow.turnon` with `serviceAccount` and `taskOwner`. A null task owner or one who leaves sends the decision to current organization administrators. Change the assignment with `capability:automation.flow.taskowner.set` and the current assignment version. Its Write step uses the organization’s chosen model for AI steps in flows. The responsible employee sees the proposed text and space in their pending decisions. The flow rechecks the account, grant, reviewer and audience before posting. A decline or expiry leaves the space unchanged.


To receive goals from employees, use **Review a goal addressed to the organization agent** in Flows. Set the conversation in the last step to the internal space you granted above. Use a service account with read and write scopes and a unique name in that space. Turn on the flow as that account. You can append instructions to the Write step after its source restrictions. Keep the two steps and the link from the draft to the review.

To configure its appearance, read the account and its current version with `capability:identity.serviceaccount.list`. Set `name` and `agentProfile` with `capability:identity.serviceaccount.update`, including that version as `expectedVersion`. The profile takes a face, a writing style and an optional `homeSpace` conversation ID. Members can discover the entry with `capability:chat.agent.home` while they belong to that space and its addressed flow is available. To remove the home entry, save the profile without `homeSpace`. A null profile clears the writing style and restores the original face.

An employee in that space types `@`, chooses the organization agent under Apps, and sends the goal. The model receives the employee's addressed text and the configured instructions. To use facts from another source, the employee supplies the relevant text. The assigned employee, or a current organization administrator when that role is vacant, reviews the reply and destination in Flows. Editing or withdrawing the goal, turning off its flow, or withdrawing the space grant stops a pending delivery. Run history shows the service account progress without providing the source text to someone holding its credential.
