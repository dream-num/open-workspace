---
name: admin-generation
description: Turning on what Office generates with a model for an organization - a presentation from instructions in Slides, with a plan a person reviews before the slides are made - choosing the model that writes it, and setting how many slides one may have and how many source documents are read and how much of each. For an administrator's agent; read it before turning the feature on or changing an office.generation setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Generated presentations

Open Workspace {{version}}. Use this when people should be able to ask Slides for a presentation in their own words, or when one asks why they cannot. A person describes the presentation and may name source documents; the model answers a plan, a title and the slides with what each says; the person changes the plan and approves it; then the slides are made, each with its text and speaker notes. Nothing is written before the approval. The model is asked through the organization's connections and nothing else: the instructions and the text of the sources the person named, each read with that person's own access.

The feature is off until an administrator turns it on with a model (Admin › Apps › AI models › Features, "Generated presentations"). The connection and the models themselves are the skill `admin-models`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:models.feature.list`: the feature `office.generation` with its switch, its version, its use `office.draft` and the model confirmed for it, and under `defaults` the chat model the organization would be proposed.
- `capability:models.model.list`: a model for the use holds conversations and answers in a given structure (the capabilities `chat` and `structured-output`). Without one, set up a connection first (skill `admin-models`).
- `capability:admin.setting.list` with scope `organization`: `setting:office.generation.maxSlides`, `setting:office.generation.maxSources` and `setting:office.generation.sourceCharacters`, each with its value in effect and its version.

## Steps

1. **Turn the feature on with its model**: `capability:models.feature.enable` with the feature `office.generation`, the version read, and for the use `office.draft` the model to confirm. Say which model will receive people's instructions and source documents, and through which connection, and wait for a yes: where the organization keeps documents on its own servers, only a connection marked private is asked.
2. **How many slides one generated presentation may have**, `setting:office.generation.maxSlides`: 20 unless changed, from 1 to 30, which one answer of a model writes in full. A person who asks for more is told the number. Lower it where the model is slow or its answers are cut; a longer presentation is made by adding slides afterwards.
3. **How many source documents one request reads**, `setting:office.generation.maxSources`: 5 unless changed, from 1 to 10; and **how much of each**, `setting:office.generation.sourceCharacters`: 16,000 characters unless changed, from 2,000 to 64,000. A person is told when a source was read in part. More of each costs more of the model's context and of the budget. A protected file is never read for a model, whatever these say.
4. **Turn it off** with `capability:models.feature.disable`: the generation capabilities (`capability:office.presentation.outline`, `capability:office.presentation.generate`, `capability:office.slide.draft`, `capability:office.doc.draft`, `capability:office.doc.proofread`, `capability:office.doc.condense`) are then refused with the reason and no longer offered to programs. Presentations and documents already made stay as they are.
5. **Spoken documents and slide narration**: turn on the separate feature `office.spoken` with a speech model confirmed for `office.speech` to offer `capability:office.doc.speak` and `capability:office.slide.narrate` (`capability:office.doc.spoken.get` remains available to read previously generated spoken audio records).
6. **Illustrations and document images**: turn on the separate feature `office.illustrations` with an `image` model confirmed for `office.illustration` to offer `capability:office.slide.illustrate` and `capability:office.doc.illustrate`.
7. **AI in Sheets**: turn on the separate feature `office.sheetAi` with a chat model supporting structured output confirmed for `office.sheetAi` to offer `capability:office.sheet.ai.cell`, `capability:office.sheet.generate`, `capability:office.sheet.revise` and `capability:office.sheet.canvas`.
8. **Isolate image subject**: turn on the separate feature `office.imageIsolation` with an `image` model confirmed for `office.imageIsolate` to offer `capability:office.image.isolate`.

## Outside the workspace

- The provider's account and its limits, where the model is not the company's own: a plan that allows the length of answer a presentation needs. You have only the administrator's word for it.

## Verify

- `capability:models.feature.list`: `office.generation` is on, with the model confirmed for `office.draft`.
- As a person of the organization, `capability:office.presentation.outline` with one sentence of instructions answers a plan. It changes nothing and makes no file. Say that you did not make a presentation unless you were asked to.
- `capability:models.usage.list` with the use `office.draft` shows the call, its model and how it ended.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `not_enabled`: Generated presentations is turned off | Step 1 was not done for this organization |
| `not_configured`: no model that can serve it is chosen | The confirmed model was removed or turned off, or cannot answer in a structure: confirm another in step 1 |
| "at most N slides at once" | The request asks for more than `setting:office.generation.maxSlides`: fewer slides, or a higher setting |
| "… is protected" | The person named a file under a protected place: its content opens only in an approved browser and is never sent to a model (decision 0044). Nothing is to change; they take the facts from another source |
| "reads at most N sources at once" | More sources than `setting:office.generation.maxSources`: fewer sources, or a higher setting |
| "The source … cannot be read" | The person named a file they may not read, or one that is gone. Nothing was sent to a model. Access is the file owner's to give, never yours |
| `rate_limited` with the budget named | The organization's or the person's AI budget is used up (skill `admin-models`) |
| None of the models answered | The connection is out of reach or the answer was cut: `capability:models.usage.list` says why for each attempt |

## Undo

`capability:models.feature.disable` for `office.generation`, and `capability:admin.setting.change` back to the values read before, from the versions they have now. A generated presentation is an ordinary file: its owner moves it to the trash, and slides added to an open presentation are taken back from its version history.
