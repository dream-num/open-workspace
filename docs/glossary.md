# Glossary

Shared terms for Open Workspace's decision layer, cross-system tracing, policies, time semantics, and decision evidence (Parts 0, Z, Z.17, and Y of the 2026-12-08 plan; [decision 0083](decisions/0083-positioning-system-of-record-for-decisions.md)–[decision 0089](decisions/0089-decision-evidence-anchors-provenance-stances.md)). Terms are listed alphabetically.

### acknowledgement
A compliance record stating which member confirmed reading a specific version of a [policy in force](#policy-in-force) and when (`Z.16`). Completion rates are shown under `S.1` minimum group size; named records are visible only to holders of a compliance privilege with every read audited, and are never used for individual evaluation ([decision 0077](decisions/0077-learning-data-never-evaluates-individuals.md), [decision 0087](decisions/0087-policies-in-force.md)).

### assumption and watch condition
An explicit premise a [decision](#decision) relies on, paired with a typed check (**watch condition**) — a bitemporal knowledge fact, a field of an outside business record (`Y.4`), a field of a smart-table record (including any project's schedule), a date, or a measure (`Z.1`, `Z.15`). When the watch condition changes, the decision's [review](#review) is brought forward with the reason.

### brief
A one-page structured summary prepared for a question or draft [decision](#decision) (`Z.4`, skill `decision-brief`). It presents the question, deadline, options and trade-offs, recommendation (with confidence, strongest counter-argument, and what would change it), [precedents](#precedent), applicable [policies in force](#policy-in-force), sources pinned with `knownAt` and any conflicts, unknowns, and [context completeness](#context-completeness). Carries `W` AI labels and `X` feedback controls, and never includes sources its reader may not read.

### cadence
The recurring schedule of a [decision type](#decision-type) (such as weekly pricing, monthly budget, or quarterly goals), aligned to the organization's calendar (fiscal year, quarters, or sprints) so the secretary opens each occurrence with its period materials and [brief](#brief) ahead of the linked calendar meeting (`Z.15`).

### confirmed
An assertion level (`Z.17 E.3`) for an [inferred](#inferred) [evidence item](#evidence-item) whose subject person has explicitly verified it, recording who confirmed it and when. Only the person concerned may confirm an inferred item about their own position.

### context completeness
A structured indicator on every [decision](#decision) showing how much of its context the workspace could observe — inside materials and discussions, references to outside records (`Y.4`), which accumulation path (`structured`, `model`, `outside-agent`, `manual`) supplied each part, and known gaps (such as outside meetings without minutes, unbridged external chats, or outside writes without receipts; `Z.8`). Briefs and precedents state gaps plainly and never present partial context as complete.

### cost of delay
The stated consequence of postponing a [decision](#decision), recorded as a sentence or an amount per period (`Z.15`). Combined with the [last responsible moment](#last-responsible-moment), it determines the priority of the decider's attention item (Part K).

### decision
A first-class working record in `modules/decisions` capturing one organizational choice across its full lifecycle (`open`, `preparing`, `ready`, `decided`, `carrying-out`, `done`, `reviewed`, `withdrawn`, plus recorded reopenings): its question, [decision type](#decision-type), people, [decision rights](#decision-rights), [option versions](#option-version), [evidence items](#evidence-item), materials pinned at `knownAt`, recommendation, chosen option, rationale, conditions, [scope](#scope), [policies in force](#policy-in-force) and [exceptions](#exception), actions, [execution plan](#execution-plan), [assumptions](#assumption-and-watch-condition), dependencies, [context completeness](#context-completeness), and [review](#review) (`Z.1`).

### decision rights
Rules stored in the single authorization service ([decision 0076](decisions/0076-roles-approvals-forms-learning-data.md)) defining, for each [decision type](#decision-type) (and optional department/scope, amount/field threshold, sensitivity label, or risk), who decides, who must be consulted, and who is informed (following RACI/DACI patterns), plus whether an agent may decide within AX1 delegation (`Z.3`, `Z.3a`, [decision 0086](decisions/0086-agents-decide-within-delegation.md)).

### decision trace
The complete, correlation-linked record of a [decision](#decision) from notice through preparation, discussion, evidence, rights, policies and exceptions, choice and rationale, carrying-out actions across systems, graded outcomes, and review — usable for audit, [precedent](#precedent) lookup, process analysis (`OCEL 2.0`), and de-identified learning datasets (`BP54`, `Y.8`, `Z.9`, `Z.17 E.13`).

### decision type
An administrator-managed definition in **Admin › Apps › Decisions** for a recurring category of organizational decision (for example, purchase, expense exception, customer discount, supplier selection, or AI release promotion). Declares [decision rights](#decision-rights), required materials or form (`BP56`), [brief](#brief) template, rationale requirement, [review](#review) period, [outcome lag](#outcome-lag), [outcome ladder](#outcome-ladder), freshness rule, [cadence](#cadence), `agentDecision` policy, default sensitivity label, retention, and execution pattern (`Z.10`).

### driver
The system that owns orchestrating a flow, sub-flow, or decision action — either Open Workspace or a named outside system (`Y.5`). When Open Workspace drives, it owns waiting, retrying, timing out, and ending; when an outside system drives, Open Workspace executes its part, reports completion at declared handover points, and never retries or times out the outside process.

### evidence item
A structured record attached to a [decision](#decision) (`Z.17 E.1`) combining one revision-pinned `PassageAnchor` (with optional [quote anchor](#quote-anchor)), author (`prov:wasAttributedTo`), valid time and record time (`prov:generatedAtTime`), kind (`proposal`, `position`, `condition`, `correction`, `withdrawal`, `fact`, or `outcome step`), target decision and [option version](#option-version), assertion level ([stated](#stated), [inferred](#inferred), or [confirmed](#confirmed)), and provenance (`generatedBy`, `derivedFrom`, and confidence when inferred).

### exception
A recorded departure from an applicable [policy in force](#policy-in-force) on a [decision](#decision), naming the policy version, the approver authorized by [decision rights](#decision-rights), the reason, and its [scope](#scope) (`Z.16`, `Z.17 E.5`).

### execution plan
How a decided [decision](#decision) is carried out over time without adding a separate project-management module ([decision 0088](decisions/0088-time-in-decisions.md)): linked `modules/todos` tasks with due dates and planned blocks, a Univer Bases smart table created from the `"execution plan"` template (milestone, start, end, owner, depends on, status, actual end, shown as a Gantt chart), or both (`Z.15`).

### graded outcome
A status recording how far an outside write or business action progressed (`Y.3`): `sent`, `accepted` (system acknowledged receipt), `stored` (confirmed by read-back or receipt), `completed in business terms` (confirmed by callback or event from the system of record — carrying the highest learning weight, `Y.9`), or `unknown` (shown separately and excluded from success/failure rates and learning datasets).

### inferred
An assertion level (`Z.17 E.3`) for any [evidence item](#evidence-item) concluded by a model, agent, or rule — including stances read from free text, emoji reactions interpreted as stances, paraphrased conditions, and causal links. Always shows its basis and confidence; may feed briefs and precedents marked as inferred, but may never count as a decision, approval step, consulted requirement, or training target until [confirmed](#confirmed) by the person concerned.

### last responsible moment
The latest timestamp by which a [decision](#decision) can be taken without losing an option (for example, when a supplier quote expires before the nominal deadline; `Z.15`).

### leading indicator
An early signal (a workspace measure or an outside business record field) declared on a [decision type](#decision-type) that shows direction before the full [outcome lag](#outcome-lag) elapses, monitored like a [watch condition](#assumption-and-watch-condition) (`Z.15`).

### lineage
The `derivedFrom` (`prov:wasDerivedFrom`) chain connecting an [evidence item](#evidence-item) that restates, quotes, or summarizes another back to its original source (`Z.17 E.4`). Confirmations and positions are counted by independent origin so restatements (for example, meeting minutes and a follow-up email repeating one spoken commitment) count once and group as `"same source"`.

### one-off exception
An [exception](#exception) whose [scope](#scope) is `this case only` (`Z.17 E.5`). Precedent searches label it `"one-off: this case only"` so the secretary never presents it as standing policy; recurring one-off exceptions to the same policy above a configured threshold prompt the policy owner to consider revising the policy.

### option version
An immutable revision of an option within a [decision](#decision) created whenever a proposal modifies its terms during discussion (for example, changing a discount from 80% to 85%; `Z.17 E.2`). Positions, conditions, recommendations, and final choices always point to a specific option version so learning distinguishes `"adopted"` from `"modified, then adopted"` (a preference pair) and `"not adopted"`.

### outcome ladder
The ordered sequence of business outcome steps declared by a [decision type](#decision-type) (for example: approved → quote sent → accepted by customer → contract signed → paid), where each step is reached by a confirmed outcome-step [evidence item](#evidence-item) from its authoritative source and reversals end validity bitemporally without overwriting record-time history (`Z.17 E.6`).

### outcome lag
The expected elapsed time declared on a [decision type](#decision-type) between taking a decision and observing its real-world outcome, which sets the default [review](#review) date (`Z.15`).

### policy in force
The specific version of a Drive document carrying the `"Policy"` classification label that has been approved and locked via `BP55` file approval and whose `[effectiveFrom, effectiveUntil]` [validity window](#validity-window) covers the queried date (`Z.16`, [decision 0087](decisions/0087-policies-in-force.md)). Represented by `Policy` in the core ontology with bitemporal valid time (`BP68`).

### precedent
A past [decision](#decision) retrieved via `decisions.precedent.search` (by type, entities, options, keywords, and — when a model is configured — similarity) under the caller's live read rights, preserving its `knownAt` context, [scope](#scope), outcome, and [review](#review) (`Z.6`).

### quote anchor
An optional excerpt stored on text-bearing `PassageAnchor` kinds (`paragraph`, `cell`, `comment`, `message`, `mailPart`, `transcriptSegment`, `minutes`) holding the exact cited text plus up to 32 characters of surrounding context before and after (`Z.17 E.8`), enabling resilient re-anchoring (`"this passage moved"`) when a document is later edited.

### reversibility
A classification on every [decision](#decision) — `reversible`, `costly to reverse`, or `irreversible` — that sets how much rigor (required materials, consulted people, rationale) the [decision type](#decision-type) demands and how fast it may proceed (`Z.1`, `Z.15`).

### review
A post-decision check raised to the decision's owner as a `P2` attention item at the review date (set by [outcome lag](#outcome-lag) or brought forward by a tripped [watch condition](#assumption-and-watch-condition) or slipped [execution plan](#execution-plan)), comparing expected against actual outcomes, process measures, feedback, and material changes since `knownAt`, and recording whether the decision was kept, adjusted, or reversed and what was learned (`Z.7`).

### scope
The intended reach of a [decision](#decision) or policy [exception](#exception), recorded as `this case only`, `until a date`, or `standing` (`Z.17 E.5`). Also used in `Z.3` and `Z.16` to name the departments, groups, organization roles, and decision types to which [decision rights](#decision-rights) or a [policy in force](#policy-in-force) apply.

### stance
A [stated](#stated) position recorded on a specific proposal's [option version](#option-version) in one click (`agree`, `disagree`, `agree with conditions`, `question`, plus `abstain` on general position items; `Z.17 E.1`, `E.15`). Offered only on linked proposals in Chat, Office comments, meeting minutes, and supported external chat platform buttons. Stances inform the decision and **never act as votes** — only the decider named by [decision rights](#decision-rights) decides, and emoji reactions never become stated stances ([decision 0089](decisions/0089-decision-evidence-anchors-provenance-stances.md)).

### stated
An assertion level (`Z.17 E.3`) for an [evidence item](#evidence-item) produced directly by its author's own exact words (quoted with its anchor) or structured act (such as an approval decision or a one-click [stance](#stance)).

### steward
The workspace person or group assigned operational responsibility for an outside connection (`Y.6`). Correlated connection health incidents and circuit-breaker alerts route to the steward and holders of `automation.connections.manage`; an optional **outside contact** (name and address) is shown to the steward for human outreach and is never contacted automatically.

### supersession
The explicit `supersedes` link by which a newer [decision](#decision) or [policy in force](#policy-in-force) replaces an earlier one while keeping the full chain intact in bitemporal valid time (`BP68`, `Z.15`, `Z.16`). Reopening or superseding a decision notifies dependent decisions for review.

### validity window
The `[effectiveFrom, effectiveUntil]` period during which a [decision](#decision) (`Z.15`) or [policy in force](#policy-in-force) (`Z.16`) applies. Approaching `effectiveUntil` raises an advance re-decision or policy-review item ahead of lapsing.
