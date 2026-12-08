---
name: admin-models
description: Setting up AI models for an organization - connections to model providers or the company's own model servers, their models and prices, the default model of each kind, turning AI features on with a confirmed model, the policy on which models and which data, budgets and quotas, and reading usage. For an administrator's agent; read it before changing anything under Admin, Apps, AI models.
metadata:
  version: "{{version}}"
  audience: administrators
---

# AI models

Open Workspace {{version}}. Use this when an administrator wants Copilot, writing help, translation, voice input or any other AI feature to work, to change which model serves a feature, to keep kinds of data on the company's own machines, or to set a budget. Nothing calls a model until three things hold: a connection that works, a model that is on, and the AI feature turned on for the organization with a model confirmed for each of its uses. A default is only a proposal: it turns nothing on.

Two kinds of administrator are involved. Connections, models, their prices and the defaults by kind belong to the **deployment's administrators**. Features, policies, budgets and usage belong to each **organization's administrators**. A refusal with `forbidden` usually means the step is the other kind's.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:models.role.list` and `capability:models.role.get`: the organization's eight named model roles (`chat` Main model, `fast` Fast model, `vision` Images in — hidden when Main model reads images, `embedding` Embeddings, `transcription` Voice input, `speech` Reading aloud, `image` Images out, `translation` Translation), each with its primary model, fallback model, count of following features, explicit use overrides (with who set them and why), and 30-day spend.
- `capability:models.connection.list`: the connections, each with its preset, address, region, whether it is private (runs on the company's own machines), its limits, its health at its last test and how many models it offers. A key is only said to be set or not.
- `capability:models.model.list`: the models the connections offer, with what each can do, its price, whether it is on.
- `capability:models.feature.list`: every AI feature of the installed modules for the organization: what it does, what it sends to its models, whether it runs when asked or by itself, whether it is on and whether the deployment offers it, each use with its model, its fallbacks and the model proposed, whether it would answer now and why not, and its calls of the last 30 days.
- `capability:models.policy.get`: the organization's policy with each setting's value, source and version, what was spent this month, in all and by line (`budget.meters`: conversations with Workspace Agents, the agents on their own, the organization's agent, workspace services), and where the budget stands, and every model with whether the organization allows it.

## Steps

1. **A connection** (deployment's administrators). `capability:models.preset.list` names the kinds there are, each with its address when the preset has one and whether it needs a key.
   - A provider that needs a key: the administrator adds the connection themselves in Admin › Apps › AI models › Connections › **Add connection**, and types the key into the field **API key**. Do not call `capability:models.connection.create` or `capability:models.connection.update` with a `key`.
   - A model server of the company's own that needs no key: `capability:models.connection.create` with `preset: "self-hosted"` (which defaults `private` to true so private-only policies may send it data), a `name`, its `address`, optional `models` where the server does not publish `/v1/models`, and its `region`. For the optional local CPU model service (`services/llm`, installed with `open-workspace add llm`), the default address is `http://127.0.0.1:3060/v1` and the deployment administrator enters the bearer key from `<data>/services/llm/provider.key` directly in Admin.
   Say where the provider keeps and processes data (`region`) only from what the administrator or the provider's console states.
   - In the first set-up the administrator does this on the set-up page, or in their own terminal with `capability:models.setup.connect`, which keeps the connection only once a model answered through it and answers that model's greeting and the models proposed. Then `capability:models.setup.main` confirms the main model (the default for `chat`, and `fast`, `vision`, and optional `reasoningEffort` where given). For speech-to-text, `capability:models.setup.speech` confirms an existing transcription model, or `capability:models.setup.connectspeech` connects a dedicated OpenAI-compatible speech provider in place and verifies `/audio/transcriptions` with a live silent-audio probe before persisting anything. None of these turns a feature on.
2. **Test it**: `capability:models.connection.test` asks the provider for its models with the connection's key, keeps them with what each can do, and answers ok or why not. Until a connection was tested it offers no models.
3. **Models**: `capability:models.model.update` turns a model on or off, corrects what it can do (a correction the next test keeps) and sets its price, from which the usage's estimated cost and the budgets are worked out. A budget counts only what has a price: check the prices before setting one.
4. **Model roles** (organization's administrators; Admin › Apps › AI models › Roles):
   - Configure each role's primary model and optional fallback model with `capability:models.role.update`. Configuring a role turns no feature on.
   - Before changing a role that already has enabled following features, call `capability:models.role.preview` to show the administrator every affected feature and the estimated 30-day cost change from recorded usage.
   - Saving with `capability:models.role.update` updates every following feature in one act with one audit record and one `models.use.changed` event, while explicit overrides keep their own models untouched.
   - Deployment administrators can also set deployment-wide initial defaults by kind with `capability:models.default.set` (`chat`, `fast`, `vision`, `embedding`, `speech`, `transcription`, `translation`, `image`).
5. **Features** (organization's administrators). Read `capability:models.feature.list` and tell the administrator, for each feature they ask for, what it sends to a model and whether it runs by itself: that is theirs to decide. Turning a feature on proposes following its role dynamically (`followsRole: true`) rather than copying a model ID. Call `capability:models.feature.enable` with the feature and `expectedVersion` (0 before its first change), or pass `uses` entries with `followsRole: false`, an explicit `model`, and an optional `overrideReason` where an override is wanted. `capability:models.setup.confirm` turns on several at once following their roles, all or nothing. `capability:models.feature.acknowledge` only marks new features as seen.
6. **One use**: `capability:models.use.list` shows every use with its feature, role, whether it follows its role (`followsRole`), its resolved or override model, its fallbacks and whether a call would be made now; `capability:models.use.update` toggles between following its role (`followsRole: true`) and an explicit override (`followsRole: false`, `model`, `overrideReason`), changes per-use fallbacks, or turns a use off within its feature.
7. **Policy and budgets** (organization's administrators), each a setting changed from the version `capability:models.policy.get` answered:
   - `setting:models.policy.allowedModels`: the models uses, fallbacks and people may use, as `<connection>/<model>`; unset, every model the deployment offers.
   - `setting:models.policy.personalChoice`: whether each person chooses their own model for Copilot and writing help.
   - `setting:models.policy.privateData`: the kinds of data (`messages`, `documents`, `recordings`, `typed`, `files`) that go only to connections marked private. A call that sends them never goes to an outside provider; it waits or fails with the reason.
   - `setting:models.budget.monthlyLimit` and `setting:models.budget.personMonthlyLimit`, in US dollars of estimated cost a calendar month (UTC); `setting:models.budget.warnPercent` (90), from which people are told; `setting:models.budget.interactive`, whether work someone waits for is refused or warned once the budget is reached. Batch work is refused at the budget either way.
   - `setting:models.budget.ownWorkMonthlyLimit` and `setting:models.budget.conversationMonthlyLimit` independently limit each person's monthly autonomous work and conversations in US dollars. Zero pauses the line. Clearing a value removes its limit. The daily autonomous-call count also applies.
   - `setting:models.budget.replay` sets a dedicated monthly spending cap in US dollars for AI configuration release sandbox replays, previewed before a replay begins and enforced on every replay call.
   - Per-person AI allowances (Google Workspace Business Plus defaults; 0 pauses the allowance, clearing restores the default): `setting:models.allowance.docStyleImitation` (30 per UTC calendar month for drafting documents imitating a sample's structure or style), `setting:models.allowance.imageGeneration` (30 per UTC calendar month for image generation), `setting:models.allowance.presentationGeneration` (20 per UTC calendar day for generating presentations from an approved outline), `setting:models.allowance.sheetGeneration` (100 per UTC calendar month for generating and revising spreadsheets), `setting:models.allowance.sheetCanvas` (60 per UTC calendar month for creating or refining a spreadsheet canvas), `setting:models.allowance.pdfSpokenSummary` (20 per UTC calendar day for spoken audio summaries of PDF files), and `setting:models.allowance.driveOrganize` (30 per UTC calendar month for previewing AI-assisted Drive file organization plans). People inspect their current standing with `capability:models.allowances.get`.
8. **Usage**: `capability:models.usage.list` answers the organization's calls, newest first: who, for which module and use, whose cost it is (`meter`, a filter too) and the outside app it came through, through which model and connection, tokens, speech seconds, estimated cost, elapsed time and outcome. It holds no prompt, answer, audio or transcript.
9. **Learning data, datasets, evaluation & gradual rollout** (organization's administrators; BP54):
   - **Capture policies & aggregate stats**: structure-only capture is on by default (never storing prompts, drafts, edits, or content). Inspect policies with `capability:models.learning.policy.list` and configure organization or per-department/per-app opt-in content capture and employee Settings notices with `capability:models.learning.policy.set`. Inspect recorded captures with `capability:models.learning.capture.list` and aggregate capture/acceptance statistics across cohorts or by department with `capability:models.learning.stats` (enforcing `setting:organization.privacy.minimumGroupSize` so small cohorts are suppressed).
   - **Dataset definitions & releases**: list, create, update, or delete definitions with `capability:models.learning.dataset.list`, `capability:models.learning.dataset.create`, `capability:models.learning.dataset.update`, and `capability:models.learning.dataset.delete`. Build a de-identified release with `capability:models.learning.release.build` (enforcing provider-terms exclusions, org-wide/structure-only audience filtering, BP21 legal holds/deletions, BP30 sensitivity labels, opt-outs/erasures, and ontology-type placeholders). Inspect releases with `capability:models.learning.release.list` and `capability:models.learning.release.get`.
   - **Human review queue & export**: inspect samples with `capability:models.learning.sample.list`, approve or reject samples with `capability:models.learning.sample.review`, and finalize the release with `capability:models.learning.release.approve`. Enqueue a standard TRL JSONL / OpenAI DPO + Croissant-RAI + Dataset Card + SHA256SUMS export package to download, S3, private Hugging Face Hub, or a provider upload API with `capability:models.learning.export.create`, and inspect jobs with `capability:models.learning.export.list` and `capability:models.learning.export.get`. Never type or repeat external upload tokens in chat.
   - **Erasure records**: inspect contributor erasure records and notices of already-exported releases with `capability:models.learning.erasure.list`.
   - **Model evaluation & rollout**: run side-by-side evaluations of a candidate OpenAI-compatible model against the current baseline on a fixed evaluation release with `capability:models.learning.evaluation.run`, and inspect results with `capability:models.learning.evaluation.list` and `capability:models.learning.evaluation.get`. Roll out a candidate model gradually per use and per department with `capability:models.learning.rollout.create`, adjust traffic percentage with `capability:models.learning.rollout.update`, inspect active rollouts with `capability:models.learning.rollout.list`, and revert immediately with `capability:models.learning.rollout.rollback`.

## Outside the workspace

- **At the model provider**, in its own console: an API key for the workspace, with the least it needs (calling models, listing them). The administrator copies it straight into Admin › Apps › AI models › Connections, field **API key**; it is sealed and never shown again.
- **For a model server of the company's own**: its address reachable from the workspace's server, and the name of the region it runs in as Admin › Account › Data regions lists it.
- Nothing else: prices and capabilities are corrected in the workspace.

## Verify

- `capability:models.connection.list`: the connection's health after the test, and how many models it offers.
- `capability:models.feature.list`: the feature on, and each of its uses answering now. A use that would not answer says why: no model, a model the policy does not allow, a connection that fails, the budget.
- A first real call: ask the administrator to use the feature once (a question to Copilot, a translation), then find it in `capability:models.usage.list` with its outcome. Until then, say that no call was verified.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| The test answers that it failed, with the provider's reason | A wrong or revoked key (the administrator replaces it in Admin, field **New API key**), a wrong address, or the provider out of reach from the server |
| `capability:models.feature.enable` refused: a use would have no model | No default of that kind and none given: name a model in `uses`, or have the deployment's administrator set the default |
| A feature is shown as not offered | The deployment withholds it (`setting:models.features.withheld`): only its administrator changes that |
| A use does not answer although its feature is on | Read why in `capability:models.use.list`: its model is off, not allowed by `setting:models.policy.allowedModels`, kept from the data by `setting:models.policy.privateData` with no private connection, or the budget is reached |
| People are refused with the budget's reason | The month's estimated cost reached `setting:models.budget.monthlyLimit` or a person's quota. Raise it only when the administrator says so; it starts again with the next calendar month |
| `conflict` on a change | Someone changed it since it was read: read again, and change from the new version |

## Undo

- `capability:models.feature.disable` turns a feature off: its uses are no longer served, and what is built on them says why. The models it held are kept for the next time.
- `capability:models.connection.update` with `enabled` false stops a connection without removing it. `capability:models.connection.remove` removes it with its models and forgets its key; defaults that named its models are left unset and uses go on to their fallbacks. Ask first.
- A policy or budget setting changed with no `value` takes the default again.
