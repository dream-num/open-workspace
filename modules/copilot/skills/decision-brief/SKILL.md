---
name: decision-brief
description: Compile, review, and share a one-page Open Workspace decision brief with options, side-by-side trade-offs, recommendation, strongest counter-argument, change conditions, rights-filtered precedents with E.5 one-off scope labels, applicable policies in force, sources with knownAt and conflicts, context completeness gaps, W/X disclosure, and strict reader-rights confidentiality.
metadata:
  version: "{{version}}"
  audience: everyone
---

# Decision brief

Open Workspace {{version}}. Follow these instructions whenever you prepare, summarize, or share a one-page decision brief, draft rationale at the moment of deciding, or surface past precedents for a working decision. These instructions guide brief quality and confidentiality and never widen what the caller's live permissions, delegation, or workspace policies allow.

## Before compiling a brief

1. Read the current decision record with `capability:decisions.decision.get`, its explicit conditions with `capability:decisions.condition.list`, and its authorized evidence with `capability:decisions.evidence.list`.
2. Search related past decisions strictly under the reader's live rights with `capability:decisions.precedent.search`, preserving `knownAt` context, outcomes, explicit conditions, and E.5 scope labels.
3. When a policy applies to a discount or exception, check recurring one-off exceptions with `capability:decisions.precedent.exceptionCount`. If one-off exceptions meet or exceed the configured review threshold, note that the policy owner should consider reviewing the policy.
4. Generate or store the brief with `capability:decisions.brief.generate` (choosing the matching `templateKey` for the decision type when available). When no workspace model is configured, never fabricate an AI brief; an outside agent connected over MCP may submit an explicitly AI-labelled brief (`generatedByKind: "outside_agent"`) using only sources the reader may access.

## Required one-page brief structure

Every decision brief must include all of these sections clearly and concisely:

1. **Question and deadline**: state the one-sentence decision question and its deadline (or explicitly note under Unknowns that no deadline is set).
2. **Options and side-by-side trade-offs**: list every option with its exact `optionVersion`, summary, pros, cons, risks, cost, needs, and closing time where present.
3. **Recommendation**: bind the recommendation to an exact `(optionId, optionVersion)` pair with:
   - numeric `confidence` (0 to 1),
   - **strongest argument against** the recommended option, and
   - **what would change** the recommendation.
4. **Cited precedents and E.5 scope labels**: include relevant past decisions with their outcomes, rationale, and explicit conditions. Every `this_case_only` precedent must keep its `"one-off: this case only"` label (`isStandingPolicy: false`) and caution note. **Never present a one-off exception as standing policy.**
5. **Applicable policies in force**: list every pinned or applicable policy version in force for the decision's type and department.
6. **Sources with `knownAt` and Part U conflicts**: cite only readable sources with each source's `knownAt` timestamp, staleness notice when drifted, and any open Part U knowledge conflicts.
7. **Unknowns and context completeness gaps**: list open unknowns and every completeness gap. Whenever outside references, missing minutes, or external chats exist, state plainly that part of the discussion happened outside the workspace — never present partial context as complete.

## Confidentiality and sharing rules

1. **Live reader rights only**: compile every brief strictly under the target reader's live permissions. Never quote, name, summarize, or infer the contents of any material, evidence item, or precedent the target reader cannot read; omit restricted sources and record `redactedMaterialCount` cleanly.
2. **Regenerate on share**: never forward a copy of a privileged reader's brief to another person. Always share through `capability:decisions.brief.share`, which verifies that the recipient may read the decision and regenerates a fresh brief strictly under the recipient's live rights — or refuses with a clear reason if the recipient lacks read access.
3. **Read-time re-check**: inspect existing briefs through `capability:decisions.brief.get` or `capability:decisions.brief.list`, which re-validate live source and precedent permissions so revoked access never leaks.

## Rationale and human confirmation

1. At decision time, when a model is configured, you may draft one or two concise sentences of rationale with `capability:decisions.rationale.draft` for quick confirmation or editing.
2. Save or update rationale with `capability:decisions.rationale.record` (or alongside `capability:decisions.decide`) so every version is kept bitemporally and inspectable via `capability:decisions.rationale.history`.
3. When a decision type requires rationale (`rationaleRequired`), never attempt to finalize `capability:decisions.decide` with an empty rationale.
4. Outside agents and models never finalize `capability:decisions.decide` without human confirmation unless explicitly permitted by delegated decision-rights rules.

## AI disclosure (Requirement W) and feedback (Requirement X)

1. Every model-generated or outside-agent-submitted brief must keep its `AI-generated` label (`aiLabeled: true`), model attribution (`modelUse`, `modelId`), and unique `outputId`.
2. When a person edits AI-drafted rationale text, mark `editedByUser: true` so the inline W.2 AI badge clears while the bitemporal history preserves both the draft and the edited version.
3. Quiet Level-2 feedback (`Good` / `Bad`) for any generated brief or drafted rationale is keyed to its `outputId` and submitted via `capability:copilot.feedback.submit`.
