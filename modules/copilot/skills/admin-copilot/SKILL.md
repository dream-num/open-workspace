---
name: admin-copilot
description: Setting up Copilot, the workspace's own assistant, for an organization - its name, the language and style it answers in, its instructions, the names offered to people's agents, how many model calls one answer may take, how long conversations are kept, and reading answers aloud. For an administrator's agent; read it before changing a copilot.profile setting or Copilot's limits. What agents may do is admin-agent-rules.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Copilot for an organization

Open Workspace {{version}}. Use this when an organization wants its assistant to have a name of its own, to answer in a language or a style, to follow the organization's instructions, or when an administrator wants to bound what one answer costs or how long conversations are kept. The organization's values are its people's defaults; each person may set their own unless the organization locks it. The settings are in Admin › Apps › Copilot. What people's agents may do on their own is a different matter: the skill `admin-agent-rules`. The model Copilot answers with is the skill `admin-models`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization` for the `copilot.` settings, each with its value, where it comes from, its lock and its version.

## Steps

Each is changed with `capability:admin.setting.change` from the version read; a `lock` with a reason keeps people from choosing their own.

1. **Who it is**: `setting:copilot.profile.name`, what the assistant calls itself; `setting:copilot.profile.language`, the language it answers in, as a tag such as `en-US` or `zh-CN` (empty: the question's language); `setting:copilot.profile.style`, `balanced`, `concise`, `detailed`, `friendly` or `formal`.
2. **Its instructions**: `setting:copilot.profile`, Markdown, the body of `agent.md`: who it is for, how it works, what it prefers. Words for the model, not a limit: they grant no access and open no tool, and what must not happen is a rule of `admin-agent-rules`. Draft them with the administrator; they decide the words.
3. **Names for people's agents**: `setting:copilot.agentNames`, the names a new Workspace Agent is offered, in place of the workspace's lists by language. A member's name is never offered.
4. **Bounds**: `setting:copilot.maxTurns` (10 model calls while answering one prompt, as the OpenAI Agents SDK's `max_turns`; an organization may lower it) and `setting:copilot.retentionDays` (548 days a conversation is kept after its last turn, the 18 months Google keeps Gemini Apps activity). Shortening the retention deletes older conversations: ask first, saying how many days.
5. **Reading aloud**: `setting:copilot.readAloud`, whether each new answer is read aloud as it arrives, by the organization's speech model or the device's voice. Off unless a person turns it on; the voice and the length are the skill `admin-voice`.
6. **Hosting calls as an agent**: `setting:copilot.callTurnPauseMs` (how long the hosting agent waits after a person finishes speaking before taking its turn, default 700 ms), `setting:copilot.callBargeInMs` (how long a person's voice must last before interrupting the agent's speech, default 200 ms), and `setting:copilot.callSpeakingShare` (the maximum share of speaking time the agent takes outside presenting, default 25%).
7. **Absent meeting recaps**: `setting:copilot.meetingRecaps` (whether each invited member's own Workspace Agent sends a private recap from the one set of minutes when they missed a meeting and have access to read them, default on).

During first set-up, an administrator who chooses to keep their agent's identity finishes the introduction with `capability:copilot.setup.finish`. This updates the organization's checklist. It preserves the agent's name, face, rules and enabled skills.

## Outside the workspace

Nothing.

## Verify

- `capability:admin.setting.list`: the values in effect with their levels and locks.
- Ask the administrator to ask Copilot something. You cannot see their screen; say so.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A person's Copilot answers otherwise | They set their own value, which the organization's does not change unless locked |
| A change is refused as a limit | The deployment set a stricter value, such as fewer model calls |
| Copilot does not answer at all | No model is chosen for its use: skill `admin-models` |
| `conflict` | Someone saved since it was read: read again |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

A setting changed with no `value` takes the deployment's again; a lock is lifted with `lock` `null`; `capability:admin.setting.history` has the value before. Conversations removed by a shorter retention cannot be brought back.
