---
name: admin-setup
description: Finishing the first set-up of a workspace - the steps of the installed modules, which are done, which were left for later and what waits for them, and taking a step off the list or putting it back. For an administrator's agent; read it before helping someone set up a new workspace or when Admin lists steps left.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The first set-up

Open Workspace {{version}}. Use this when a workspace was just installed, or when Admin's home shows the list "Set up your workspace". Each installed module may bring steps of its own: the administrator and the organization, a model that works, a model for speech, the AI features to turn on first, and others as modules are added. Every step after the administrator's can wait; nothing is on because a step was passed.

## Rules

1. **Never ask for a secret, and never repeat one.** A password, a provider's key or the set-up link are typed by the administrator on the set-up page (`#/setup`) or in their own terminal, never into this conversation, and never passed to a capability by you. If one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes. Turning an AI feature on is asked the same way.
3. **Say what you could not verify.** A step you could not check, a state you could not read: name each in your answer, with what is still left.
4. **This skill opens nothing.** Where a tool named here is not among yours, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`): say so, and walk the administrator through the set-up page instead.

## Check first

- With Drive and Office installed, `capability:drive.samples.ensure` creates the administrator's personal getting-started document and a sheet of their outstanding setup steps, or recovers the same files. No model is required. Use `capability:drive.samples.get` to read the current personal links.
- `capability:admin.setup.get`: every step of the installed modules for the organization, in order, with what it decides, the capabilities that do it in the order to call them, whether it is required, its state (`todo`, `done`, `later`, `dismissed`), the steps it waits for and, for one left for later, what is absent meanwhile. `left` counts what is neither done nor dismissed.

## Steps

1. **Do a step** with the capabilities it names, as its own runbook says: the models' steps are in the skill `admin-models`; the administrator's step is done by the administrator on the set-up page or with `openworkspace setup` in their terminal.
2. **Leave one for later**: `capability:admin.setup.step.defer` with the `step`. It stays listed, and what depends on it says it waits. The administrator's step cannot wait.
3. **Take one off the list** without doing it: `capability:admin.setup.step.dismiss`. Nothing it would have set changes. `capability:admin.setup.step.reopen` puts a step left for later or dismissed back as to do.
4. **Tell the administrator** what is left and what each waiting step keeps absent, from `meanwhile`.

## Feature suites

- `capability:admin.featureSuites.list`: inspects the 8 workspace Feature Suites (`workspace.core`, `automation.flows`, `decisions.core`, `decisions.governance`, `policies`, `ai.assistant`, `ai.operations`, `ai.extraction`), their ON/OFF state, dependency tree, and effective visibility (AI suites stay hidden when no model is configured).
- `capability:admin.featureSuites.set`: enables or disables a Feature Suite for the organization (with `{ suiteId, enabled }`), enforcing lock and dependency rules (`decisions.core` cascades off `decisions.governance` and `ai.extraction`; enabling `decisions.governance` or `ai.extraction` enables `decisions.core`). Ask the administrator before changing workspace Feature Suites.

## Outside the workspace

- Nothing for this list itself. A step may need something outside, such as a model provider's key: its own runbook says what.

## Verify

- `capability:admin.setup.get` again: the step's state is what was asked, and `left` is what the administrator expects.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `precondition_failed` on defer or dismiss | The step is required: the administrator's account cannot wait. It is done on the set-up page |
| `not_found` for a step | No installed module declares it: read the list again |
| A step stays `todo` after its capabilities ran | Its module says it is done from its own data, as the models' step does once the main model is confirmed: do the step's last capability |

## Undo

- `capability:admin.setup.step.reopen` undoes a defer or a dismissal. A step its module says is done stays done.
