# 0078 AI features follow the model of their role

Date: 2026-12-06. Status: accepted, by the owner's supplementary requirements of 2026-12-06 (second supplement, Part R.2 and Part P.2 item 4). Supersedes point 2 of [decision 0054](0054-ai-features-are-turned-on.md) while keeping point 1 unchanged.

## Context

[Decision 0054](0054-ai-features-are-turned-on.md) established two rules: (1) configuring a model turns nothing on, because each AI feature stays off until an administrator turns it on; and (2) turning a feature on copies the default model of its kind onto each of the feature's uses, after which changing the default changes no feature that is already on.

In practice, Open Workspace now declares roughly 40 model uses across roughly 36 features spanning eight model kinds (`chat`, `fast`, `vision`, `embedding`, `transcription`, `speech`, `image`, `translation`). Because each enabled feature holds a copied model ID, upgrading an organization's main model requires updating up to 40 uses individually (risking stragglers left on an obsolete model), and an AI configuration release ([Part M](../requirements-business-plus.md#process-operations-and-the-learning-loop-bp59)) evaluating a new main model would have to enumerate dozens of individual overrides instead of one role change.

## Decision

1. **Point 1 of decision 0054 stands unchanged.** Configuring a connection or model turns nothing on; every AI feature keeps its own switch and starts off until an administrator turns it on (or confirms it through quick set-up).
2. **Superseding point 2 of decision 0054: enabled uses follow their role dynamically.**
   - Each of the eight model kinds is presented to administrators as a named **role**: **Main model** (`chat`), **Fast model** (`fast`), **Images in** (`vision`, hidden when the main model accepts images), **Embeddings** (`embedding`), **Voice input** (`transcription`), **Reading aloud** (`speech`), **Images out** (`image`), and **Translation** (`translation`, alongside dedicated translation services from [decision 0053](0053-automatic-translation-and-dedicated-services.md)).
   - When an administrator turns on a feature, Admin proposes **"follows the main model"** (or the use's role). Once confirmed, the use **references its role** rather than storing a static copy of a model ID.
   - Changing a role's model updates every use that follows that role in a single act, emitting one audit record and one `models.use.changed` event. Admin displays how many features follow the role and the estimated cost impact from the previous 30 days before saving.
   - **Fallbacks** are configured per role and inherited automatically by every use following that role.
   - **Overrides** are an advanced view: an individual use (or task under a use, for a specialist model in Part L.3 / Part M.7) may name its own explicit model ("overrides its role"), listed beneath the role it departs from with who set it and why.
   - **Personal choices** (`models.personal.*`) remain unchanged for uses declared `personal` within the organization's allowed models.
3. **Roles resolve per AI configuration release so rollouts, replay, and A/B tests stay whole (owner's condition, 2026-12-06).**
   - Role bindings live inside an organization's AI configuration release (Part M.3), not solely as a single global mutable row.
   - **Department rollouts (M.5):** departments assigned a candidate release resolve roles from that candidate release while other departments keep the current release. Departments differ only through releases, never through a second manually edited role table.
   - **Random A/B experiments (M.5):** each arm is a release whose roles resolve independently, so comparing main model X against main model Y is two releases differing in one role.
   - **Sandbox replay (M.4):** replays execute the candidate release with its role bindings identically to production resolution.
   - **Narrower overrides:** changing a single use creates a candidate release adding an override for that use while leaving the role intact.
4. **Lossless migration for existing organizations.** On upgrade, any enabled use whose configured model equals its kind's current default is migrated to follow its role; any use pointing at a different model is preserved as an explicit override. Zero live traffic changes model on upgrade.

## Alternatives

- **Keep static model copies on every use (status quo of decision 0054 point 2):** Forces up to 40 repetitive edits when changing the main model and fragments release diffs, rollouts, and A/B experiments.
- **Auto-enable features as soon as a role model is set:** Violates point 1 of decision 0054 and starts background features (indexing, transcription, proactive work) without explicit administrator consent.
- **Maintain a separate per-department role table outside releases:** Allows departments to drift out of sync with sandbox replay and rollback history, violating the owner's condition that releases keep rollouts and experiments whole.

## Consequences

- Point 2 of [decision 0054](0054-ai-features-are-turned-on.md) is superseded.
- [docs/design/models.md](../design/models.md) adds the **Roles** tab as the first tab in Admin › Apps › AI models, updates the Features tab and quick set-up, and revises acceptance scenarios `AI-01` and `AI-10`.
- `BP61` (`#1206`) implements role-based model resolution, the Roles tab, lossless upgrade migration, and release-aware role binding for `BP59` (`#1204`).
