---
name: admin-voice
description: Setting up voice input and reading aloud for an organization - which engines may turn speech into text (a speech model, the person's device, the browser's or phone's maker), keeping speech in the company, how long one may speak, a monthly budget, tidying what was said, and the voice and length of what is read aloud. For an administrator's agent; read it before changing a models.voice or models.speech setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Voice input and reading aloud

Open Workspace {{version}}. Use this when people should be able to speak into the composers of Chat and Copilot and send voice messages, when an administrator worries where their speech goes, or when answers should be read aloud. Speech can become text in three places: a speech model the workspace calls (`server`), a recognizer on the person's own device (`device`, where no audio leaves it), or the speech service of the browser's or phone's maker (`vendor`, which sends the audio to that company). The settings are in Admin › Apps › Models; the speech models themselves, their connections and each use's model, are the skill `admin-models`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `organization` for every `models.voice.` and `models.speech.` setting, each with its value, where it comes from, its lock and its version.
- `capability:models.feature.list`: whether the voice features are on (such as `chat.dictation`, voice input in Chat, and `chat.voiceTranscripts`), with which model.
- Ask what the organization's rule is for audio leaving the company: it decides the first two steps.

## Steps

1. **Where speech may go.**
   - `setting:models.voice.engines`: the engines allowed, among `server`, `device` and `vendor`. It is the deployment's limit, which an organization may shorten and not widen.
   - `setting:models.voice.onDevice` (on): recognition on the person's device. Nothing leaves the device, so it is the only engine an end-to-end encrypted conversation may use: off, such a conversation has no voice input.
   - `setting:models.voice.vendorService` (off): the browser's or phone's maker's service, which sends audio to a company the organization did not choose, in a region nobody chose. Turning it on is a decision about where people's voices go: ask first, and say so plainly.
   - `setting:models.voice.companyOnly` (off): speech goes only to connections marked private, on the company's own machines, or stays on the device; a cloud speech model is never called and the vendor's service is not offered.
2. **How people speak**, defaults each person may change unless locked: `setting:models.voice.engine` (the engine tried first), `setting:models.voice.ending` (`send` at once, or `review` in the composer first), `setting:models.voice.silence` (seconds of silence that end and send; 0, the default, never ends on a pause).
3. **Limits**: `setting:models.voice.maxSeconds` (120 seconds at once into a composer), `setting:models.voice.messageMaxSeconds` (600, a voice message's longest, Google Chat's 10 minutes), and `setting:models.voice.monthlySeconds` (seconds of audio speech models may turn into text in a calendar month, UTC; 0 sets no limit, and used up, voice input is refused with the reason until the month ends; the device's recognition does not count).
4. **Tidying**: `setting:models.voice.tidy` lists the voice uses, by id such as `copilot.voice`, whose transcripts a fast text model tidies (filler words and false starts removed, punctuation fixed, no word added) before they are sent. The model is sent the words said; the person sees the result as a proposal. Empty, tidying is off.
5. **Reading aloud**: `setting:models.speech.voice` (the speech model's voice by its name at the provider, `alloy` unless changed) and `setting:models.speech.maxCharacters` (4,096 characters read at once, ending at a sentence near that length). Whether Copilot reads each answer aloud is `setting:copilot.readAloud` (skill `admin-copilot`).
6. **Live speech in calls**: `setting:models.live.maxSeconds` (1,800 seconds, the deployment's) is the longest one utterance heard in a call may be when it is sent to a speech model whole; a longer one is refused before it is read to its end. It is set by the variable `WORKSPACE_MODELS_LIVE_MAX_SECONDS` and read at once.

Each setting is changed with `capability:admin.setting.change` from the version read, a `lock` with a reason fixing one for everyone.

## Outside the workspace

Nothing here; a speech model's connection is set up as the skill `admin-models` says, and a private one runs on the company's machines.

## Verify

- `capability:admin.setting.list`: the values in effect with their locks.
- Ask the administrator to speak into Chat's composer. You cannot hear or see it; say so.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| No microphone in a composer | No engine is allowed or none is available on that device, the feature's use has no model, or the conversation is encrypted and recognition on the device is off |
| Voice input is refused until the month ends | `setting:models.voice.monthlySeconds` is used up |
| The vendor's service is not offered | It is off, `vendor` is not among the deployment's engines, `setting:models.voice.companyOnly` is on, or the conversation is encrypted |
| A setting cannot be widened | The deployment's value is a limit the organization may only shorten |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

A setting changed with no `value` takes the deployment's again, and a lock is lifted with `lock` `null`; `capability:admin.setting.history` has the value before. Audio already sent to a model or a vendor cannot be called back.
