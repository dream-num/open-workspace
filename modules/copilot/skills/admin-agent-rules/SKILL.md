---
name: admin-agent-rules
description: Setting what people's Workspace Agents may do in an organization - the rules by level (deployment, organization, group, person) where the strictest wins, autonomy, proactive work, each kind of act and each app, locking a rule, the daily budget, the organization's instructions and published skills, explaining why an agent may or may not do something, and stopping agents. For an administrator's agent; read it before changing a copilot.agent setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# What agents may do

Open Workspace {{version}}. Use this when an administrator wants to limit or widen what the Workspace Agents of the organization's people do on their own, for everyone or for a group; asks why someone's agent did or did not do something; or needs every agent stopped now. An agent never holds more access than its person: these rules only narrow what it does with that access. They are set at four levels, each setting the room for the one below: the deployment, the organization, a group with administrators of its own, and the person. Across the levels and across all of a person's groups, **the strictest rule wins**: forbidden over ask first, ask first over allowed; the smallest limit.

You are an agent under these same rules. Changing them changes what you may do from your next call. Never loosen a rule to get your own task done: say that the rule stops you, and let the administrator decide.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization` lists every `copilot.` rule with its value in effect, the level it comes from, whether a level above locked it, the organization's own value and its version. With scope `group` and a `groupId` it shows a group's.
- `capability:copilot.policy.get` reads every rule of the caller's own agent in effect, each with the level that set it, its lock and the values still open: a quick way to see what the levels add up to for one person, the administrator.
- `capability:copilot.policy.explain` with a capability's id says what the caller's agent may do with it and why: allowed, ask first or forbidden, with the rule that decided and its level.
- `capability:copilot.agent.list` lists the organization's agents: each with its name, its person, and whether it is active or suspended.

## Steps

Each rule is a setting, changed with `capability:admin.setting.change` from the version it was read at. For a group, add its `groupId`. A `lock` with a reason fixes the rule for the levels below; `null` lifts it. `capability:admin.setting.preview` answers what would be in effect without keeping anything: use it before a change that affects everyone, and read the answer to the administrator.

1. **How far an agent goes before asking**, `setting:copilot.agentAutonomy`: `suggest` (it proposes everything), `forMe` (it does what affects only its person and proposes the rest), `forMeAndOthers` (the default).
Use `setting:copilot.allowMeetingPreparation` to permit or disable meeting preparation for an organization or group. Each employee controls `setting:copilot.prepareMyMeetings` through `capability:copilot.meetingprep.configure`. Read `capability:copilot.meetingprep.settings` for the employee's effective choice. A private brief is available through `capability:copilot.meetingprep.get` for their current occurrence. With `capability:copilot.meetingprep.format` employees choose `setting:copilot.lightMeetingPreparation` to receive up to three live source links in private Chat. They can create the editable document for that occurrence using `capability:copilot.meetingprep.expand`.

2. **Working on its own**: `setting:copilot.agentProactive` (whether it works on a schedule and on events besides answering in Copilot), `setting:copilot.agentWakeSchedule` (how often agents check within their person's working hours, down to 1 minute; for example, every minute is `FREQ=MINUTELY;INTERVAL=1` and every two weeks is `FREQ=WEEKLY;INTERVAL=2`), `setting:copilot.agentWakeMinutes` (the check interval in minutes from 1 to 1,440, default 10, configurable at organization, department, group, and person scopes; lower levels may pick less frequent unless allowed above), `setting:copilot.agentWakeMinMinutes` (safety floor for the fastest wake interval lower scopes may select, default 10), `setting:copilot.agentWakeConcurrency` (per-organization concurrent runs on the `copilot.agents` queue, default 4, up to 64), and `setting:copilot.agentDailyBudget` (model calls a day on its own, 250 unless changed; spent, it stops acting on its own until the next day). Before saving a cadence change, call `capability:copilot.wake.preview` to show expected monthly model spend, queue load, recommended concurrency, and the zero-model-call guarantee for idle wakes. A proposal is a request its person decides, and waits as long as any request does, `setting:workspace.requestLifeDays` (7 days unless changed).
3. **Each kind of act, by what a capability does**, each `allowed`, `ask` or `forbidden`: `setting:copilot.agentReadActions` (only reads), `setting:copilot.agentWriteActions` (changes in the workspace), `setting:copilot.agentExternalActions` (reaches outside the workspace; `ask` by default), `setting:copilot.agentDestructiveActions` (cannot be undone; `ask` by default).
4. **Speaking for its person**, each `allowed`, `ask` or `forbidden`: `setting:copilot.agentSpeaksChat`, `setting:copilot.agentSpeaksMail`, `setting:copilot.agentSpeaksInvitations`, `setting:copilot.agentSpeaksComments`; mail that leaves the organization, `setting:copilot.agentOutsideMail` (`ask` by default); and submitting forms on their behalf, `setting:copilot.agentSubmitForms` (`ask` by default, so the agent shows filled answers before submitting).
5. **Each app**, `off`, `read` or `change`: `setting:copilot.agentAppDrive`, `setting:copilot.agentAppOffice`, `setting:copilot.agentAppChat`, `setting:copilot.agentAppMail`, `setting:copilot.agentAppCalendar`, `setting:copilot.agentAppContacts`, `setting:copilot.agentAppMeet`, `setting:copilot.agentAppSites`, `setting:copilot.agentAppAutomation`, `setting:copilot.agentAppKnowledge`, `setting:copilot.agentAppMedia`.
6. **Memory**: `setting:copilot.agentMemory`, whether an agent keeps notes on its person's work and preferences, which its person reads, corrects and clears.
7. **Appointed to a place (meetings and spaces)**, each at decision 0042's four narrowing levels (AGH-030):
   - Role switches (on by default): `setting:copilot.agentHosts` (hosting meetings), `setting:copilot.agentAttends` (attending meetings), `setting:copilot.agentManagesSpaces` (managing Chat spaces). Off for a group, appointing is shown disabled to its members with the rule and its level, and refused (HAT-04).
   - Meeting hearing switches: `setting:copilot.agentHearsMeetings` and `setting:copilot.agentHearsWithGuests`.
   - Meeting host act ceilings (`never`, `ask`, or `free`): `setting:copilot.agentHostRemoveParticipant`, `setting:copilot.agentHostEndCall`, `setting:copilot.agentHostRecord`, `setting:copilot.agentHostAdmit`, `setting:copilot.agentHostMute`, `setting:copilot.agentHostLock`, `setting:copilot.agentHostMessage`, `setting:copilot.agentHostAgenda`. Tightening an act to `never` takes effect on the host agent's very next call without remaking the appointment (HAT-16).
   - Space managing switches: `setting:copilot.agentSpaceManagedMode` (whether managed mode may be turned on) and `setting:copilot.agentOrganizationAgentSpaces` (whether an organization agent may be appointed to a space).
   - Space managing act ceilings (`never`, `ask`, or `free`): `setting:copilot.agentSpacePin`, `setting:copilot.agentSpaceDecisionLog`, `setting:copilot.agentSpaceAdmit`, `setting:copilot.agentSpaceTodos`, `setting:copilot.agentSpaceSummaries`, `setting:copilot.agentSpaceAnswer`.
   - Per-place budgets and flood limits (AGH-031, AGH-032): `setting:models.budget.meetingLimit` (per-meeting budget in USD; unset falls back to appointer's agent budget), `setting:models.budget.spaceMonthlyLimit` (per-space monthly budget in USD), `setting:copilot.callUnpromptedPerHour` (default 12), `setting:copilot.callUnpromptedCooldownSeconds` (default 15), and Chat's space flood limits (`setting:chat.agents.perHour`, `setting:chat.agents.perDay`, `setting:chat.agents.perThread`, `setting:chat.agents.waitSeconds`).
   - Activity and Undo (AGH-033, AGH-034): `capability:identity.activity.list` accepts `placeType`/`placeId` or `delegation` for the appointer, host/manager or administrator; `capability:identity.activity.undo` reverses reversible acts and records the undo with the appointment's grant id in `capability:admin.audit.list`.
8. **What every agent is told**: `setting:copilot.policy`, instructions every assistant of the organization follows before anyone's own. They are words for the model, not a limit: what must not happen is a rule above, not a sentence here.
9. **Skills**: `setting:copilot.personalSkills`, whether people may use the skills they write. Department-targeted welcome skills live on `setting:organization.welcomeSkillDepartments` (in `admin-groups`). An administrator publishes a skill for everyone with `capability:copilot.skill.publish` (optionally with `role: "host"` or `role: "spaceAgent"` so an organization version takes the place of the shipped `host-a-meeting` or `manage-a-space` skill) and takes it back with `capability:copilot.skill.unpublish`. Inspect active hosting and managing skills with `capability:copilot.skill.roles`. A skill is instructions and never widens what an agent may do.
10. **Pending changes and prompt-injection flags** (in Admin › Apps › Workspace Agent › Pending changes & safety):
   - Initiation-based defaults at the narrowing levels (lower levels may only tighten `direct` to `pending`, never loosen): `setting:copilot.pendingChanges.ownRequests` (`direct` by default, with one-step undo and version attribution `"by your secretary"`, or `pending` to require review) and `setting:copilot.pendingChanges.autonomous` (`pending` by default for autonomous secretary and personal flow edits on personal documents, or `direct` where policy allows; outside MCP/OAuth/browser agents and Shared Drive edits always go to a worktree).
   - Mandatory detail-review deletion thresholds before one-click confirmation: `setting:copilot.pendingChanges.detailDeleteCells` (50 cells by default) and `setting:copilot.pendingChanges.detailDeleteParagraphs` (10 paragraphs by default). Any deleted sheet, slide or table, any sensitivity-labeled document, or any outside-origin proposal always requires opening details first.
   - Prompt-injection flags: external or untrusted sources carrying hidden instructions, bidi overrides or assistant override directives are flagged and blocked from triggering automated proposals. Inspect active flags with `capability:copilot.injection.list`, and after reviewing the source with the administrator, clear a false-positive flag with `capability:copilot.injection.clear` (audited).

A change applies from each agent's next call, also inside a run that is going. A person sets their own agent within what is left open, in Copilot's settings; a level above is never loosened from below.

Document review also respects the organization's "Offer worktrees" (`setting:features.worktree.enabled`) and each document's stricter "Agent changes need review" switch, in the skill `admin-agent-permissions`, with requests and confirmations.

## Outside the workspace

Nothing. Every rule is a setting of the workspace. What is outside it is the decision itself: which groups get which rules is the organization's to settle, and where a works council or a policy has a say, the administrator asks them, not you.

## Verify

- `capability:admin.setting.list` again: the rule's value in effect, its level and its lock.
- `capability:copilot.policy.explain` with the id of a capability the rule governs: it names the rule that decides, its value and the level. It explains the caller's own agent; for another person, they or a group administrator ask it themselves.
- `capability:admin.audit.list` shows calls refused by a rule, each with the rule and the level that set it.
- You cannot see another person's agent decide. Say whose agent the explanation was for.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A change is refused: a limit would be loosened | A level above set a stricter value. Only that level loosens it |
| A change is refused as locked | A level above locked the rule, with its reason. Read the reason to the administrator |
| `conflict` | Someone saved since it was read: read again and change from the new version |
| An agent call answers `forbidden` with `forbidden_by_policy`, a rule and a level | That rule at that level forbids it. It is the rule working |
| An agent asks its person where it used to act | A rule is `ask` now, or the autonomy was lowered. Expected after the change |
| A group's rule does not take effect for someone | They are in another group whose rule is stricter, or the organization's is: the strictest wins |

## Undo

- A rule changed with no `value` gives up that level's own value and takes the level above again. A lock is lifted with `lock` `null`.
- `capability:admin.setting.history` lists the changes of a rule at the organization or a group, newest first, with who made each: the value before is there.
- **Stopping agents now**: `capability:copilot.agent.stop` with a `person`, or `all` true for every agent of the organization: every run ends, what was queued is cancelled, and nothing more is sent; an agent stopped does nothing on its own and still answers its person in Copilot. `capability:copilot.agent.resume` with the `person` lets one work on its own again. Stopping everyone's agent is asked first unless the administrator already said to do it.
