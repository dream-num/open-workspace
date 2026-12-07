# 0082 Feedback on every AI output without interrupting work

Date: 2026-12-07. Status: accepted (BP69, Supplementary Requirement X, `X.1`–`X.7`). Extends [decision 0054](0054-ai-features-are-turned-on.md), [decision 0077](0077-learning-data-never-evaluates-individuals.md), [decision 0078](0078-ai-features-follow-role-models.md), and [decision 0081](0081-bitemporal-knowledge-access.md).

## Context

Open Workspace produces AI outputs across Copilot answers, Gems, research reports, meeting minutes, generated documents, slides, images, proactive messages, external chat platform replies, inline completions, summaries, captions, translations, search answers, pending changes, approval summaries, and proposed flows or skills.

Asking people to rate every AI answer with pop-up surveys disrupts real work and drives alert fatigue. Conversely, relying only on passive logs misses concrete accuracy, staleness, and missing-source reports that distinguish a stale knowledge source from a weak prompt or model. Feedback must therefore feed directly into the workspace's existing learning store (`BP54` / `N.6`), bitemporal knowledge conflict review (`BP68` / Part `U`), process operations replay and rollout guardrails (`BP59` / `M.4` & `M.5`), and Part `K` attention pacing — while upholding strict employee privacy (`decision 0077`, Part `S.1`) and strict model-configuration gating (`decision 0054`).

## Decision

1. **Four-level non-interruptive feedback taxonomy (`X.1`).**
   - **Level 0 (quiet default):** With no active feedback request, the workspace never interrupts a person to ask for feedback.
   - **Level 1 (implicit signals from natural work, `X.2`):** Edits, confirmations, discards (`N.6`), and extended interaction signals (`copied`, `inserted`, `regenerated`, `re_asked`, `abandoned`) are captured quietly without prompting.
   - **Level 2 (always-available quiet explicit controls):** Every AI output offers unobtrusive `Good` / `Bad` / `Problem` actions. Choosing `Good` records immediately and asks nothing more. Choosing `Bad` or `Problem` optionally accepts structured reasons (`inaccurate`, `out_of_date`, `missing_sources`, `not_what_i_asked`, `unsafe_or_inappropriate`, `tone_or_style`, `other`) and an optional short note.
   - **Level 3 (targeted, time-boxed administrator feedback requests):** Administrators holding `models.learning.manage` may create scoped requests targeting one `feature`, `task`, `skill`, or `release_rollout` for selected departments or groups. Requests name who is asking (`askerLabel`) and stop automatically at `endsAt` (or earlier via `copilot.feedbackRequest.stop`). Hard platform limits apply unconditionally regardless of request settings:
     - at most **one** feedback request prompt per person per day across **all** active requests;
     - at most `maxPerPerson` prompts per person per request;
     - **never** while the person is in a meeting, focus time, quiet hours, or out of office (live `CALENDAR_OOO_PORT.availability` check);
     - **never** on an output where the person already gave explicit feedback or triggered an implicit signal;
     - each person can opt out of Level 3 requests (`copilot.feedback.preferences.set`) while keeping Level 2 controls available.

2. **Extended implicit signals stored alongside N.6/BP54 with explicit weights (`X.2`).**
   - Implicit signals (`copied`, `inserted`, `regenerated`, `re_asked`, `abandoned`) carry default weights (`copied: medium`, `inserted: high`, `regenerated: high`, `re_asked: high`, `abandoned: low`) and write both to `ai_feedback` and to `models_learning_captures` (linked by `capture_id`) so every downstream learning pipeline sees one unified signal stream and deletions cascade atomically across both stores.

3. **Knowledge before models (`X.4`).**
   - When feedback cites `out_of_date` or `missing_sources` on an output with recorded `knowledgeSources`, the feedback service calls `BITEMPORAL_KNOWLEDGE_PORT.flagSourceReview` to inspect Part `U` valid-time staleness and open conflicts and raise one deduplicated P2 review attention item for the KG3 entity type owner or knowledge administrators — strictly enforcing `decision 0081` (`U.4`) current-access filtering so no recipient receives titles or details of sources they cannot currently read — before recommending prompt or model tuning.
   - Weekly quality spikes (a task, skill, or knowledge source whose 7-day `Bad` rate doubles relative to the prior baseline week above minimum sample and S.1 privacy thresholds) raise one deduplicated P2 attention item (`copilot.feedback.spike`) to administrators holding `models.learning.manage`, attaching example output references only when BP54 content capture was enabled for those records.
   - `Bad` ratings accompanied by a written note are offered as candidate evaluation cases (`copilot.feedback.candidates.{list,decide}`). Accepted cases become mandatory non-regression checks in M.4 sandbox replay (`models.release.replay`).
   - Department rollouts (`models.release.rollout`, `M.5`) enforce `maxBadFeedbackRate` guardrails under S.1 minimum group size and automatically roll back a breaching department with a P0 alert (`models.release.rolledback`).
   - Promoting a fixing release (`models.release.promote`, `X.5`) sends each affected reporter at most one aggregate resolution notification (never naming who reported).

4. **Strict privacy and full cross-dataset erasure (`X.6`).**
   - Feedback stays strictly local to the organization and is never sent to outside model providers or vendors.
   - Extending [decision 0077](0077-learning-data-never-evaluates-individuals.md), feedback never evaluates, scores, or ranks individual employees. No manager, HR, or admin query filters by person.
   - Every aggregate statistic (`copilot.feedback.stats` and M.5 guardrail aggregation) enforces `organization.privacy.minimumGroupSize` (default `10`, hard floor `5`, failing closed if directory memberships are unavailable) with `applyComplementarySuppression`.
   - Output text snapshots are stored as `NULL` unless BP54 content capture is explicitly enabled for the caller's department and app, the caller has not opted out or requested erasure, and sensitivity/audience policy permits it (`structure_only` default).
   - Every person can list (`copilot.feedback.list`) and delete (`copilot.feedback.delete`) their own feedback, and `models.learning.erasure.request` purges every feedback row for the person. Deletion removes the record from `ai_feedback`, `ai_feedback_request_prompts`, linked `models_learning_captures`, linked `models_learning_release_samples`, and evaluation candidate sets so deleted feedback leaves every dataset.

5. **Strict Decision 0054 / X.7 gating when no model is configured (`X.7`).**
   - When an organization has no AI model configured (no enabled connection/model with an active role, feature, or use binding), every `copilot.feedback.*` and `copilot.feedbackRequest.*` capability reports `availability: { state: "not_configured" }`, is omitted from MCP `tools/list`, refuses execution with `WorkspaceError("not_configured")`, and exposes no feedback controls.

## Alternatives

- **Prompting after every AI answer with a thumbs-up/down modal:** Rejected; causes severe alert fatigue and violates Part `K` attention pacing.
- **Keeping feedback in an isolated analytics table disconnected from BP54 learning, Part U knowledge, and M.4/M.5 releases:** Rejected; prevents feedback from fixing stale knowledge, gating regressions in sandbox replay, protecting department rollouts, or honoring unified erasure.
- **Allowing feedback endpoints to stay active before any AI model is configured:** Rejected; contradicts [decision 0054](0054-ai-features-are-turned-on.md) and Requirement `X.7`.

## Consequences

- `platform/core/src/ai-feedback.ts` and `platform/server-core/src/ai-feedback.ts` define the shared types, event schemas, and `AI_FEEDBACK_PORT` cross-module contract.
- `platform/database` adds strictly additive paired SQLite/PostgreSQL migrations `690`–`693` (`ai_feedback`, `ai_feedback_requests`, `ai_feedback_request_prompts`, `ai_feedback_user_prefs`, `ai_output_registry`, `chat_platform_output_links`).
- `modules/copilot`, `modules/minutes`, `modules/office`, `modules/knowledge`, `modules/models`, `modules/identity`, `connectors/slack`, and `protocols/ag-ui` wire the complete end-to-end loop across HTTP, MCP, CLI, Flows, Slack, and AG-UI.
