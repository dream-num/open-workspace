# 0077 Learning data is never used to evaluate individuals

Date: 2026-12-06. Status: accepted, by the owner's supplementary requirements of 2026-12-06 (second supplement, Part L.6 and Part S.1). Extends [decision 0076](0076-roles-approvals-forms-learning-data.md) (BP54 learning datasets).

## Context

Open Workspace captures behavioral signals from everyday work — confirmations, edits, discards, trajectories, process measures, and attention reactions (BP54, Part L, Part M, Part N, Part K) — so that an organization can improve its skills, flows, prompts, and privately owned specialist models.

Employees will not trust an assistant or share real corrections if learning records or model traces can be turned into surveillance or individual performance grading by managers or HR. Even when APIs expose only aggregate metrics, an aggregate over a very small department or narrow filter (for example, a two-person team or two filters differing by one person) still identifies an individual. In addition, regional workplace and privacy laws — including employee-representative consultation duties in parts of the European Union and employee notice expectations under Japan's Act on the Protection of Personal Information (APPI) — apply before an organization enables content capture.

## Decision

1. **Aggregate-only use of captured learning data.** Captured behavioral data, decision labels, process measures, and attention metrics are used strictly in aggregate to improve skills, flows, prompts, specialist models, and organizational processes. They are never used to evaluate, score, rank, or surveil individual employees.
2. **No per-person query capability or page for managers or HR.** This guarantee is enforced in the platform, not merely stated in policy:
   - The capture store and trace store expose **no query by person** over HTTP, MCP, CLI, or Admin pages for managers, HR, or administrators.
   - The only two person-scoped operations permitted are: (a) a person's **own self-service view** ("What of my work was used for learning", located in the account menu beside *My agents*, displaying the department switches that apply to them and their opt-out control where required by law), and (b) a person's **erasure** flow (BP54, SR-D.3).
3. **Mandatory regional duty confirmation before enabling content capture.** Before an administrator enables content capture for any department or app, the Admin page displays the regional legal duties that may apply — specifically employee-representative / works-council consultation duties in parts of the European Union and the notices expected under Japan's APPI — and requires explicit audited confirmation that those duties have been met before saving.
4. **Minimum group size for every figure about people (`S.1`, BP64).**
   - `modules/organization` provides the setting `organization.privacy.minimumGroupSize`, defaulting to **10** with a hard non-lowerable floor of **5** (following Microsoft Viva Insights' Copilot Dashboard defaults: 10 default, 5 minimum). Administrators holding the privacy privilege may configure it within `5..∞`, and every change is audited.
   - Every dashboard, report, and programmatic endpoint (HTTP, MCP, CLI) showing aggregate figures about people — including the Learning dashboard, process measures by department or group, attention measures, pending-change confirmation/edit/discard rates, and AI feature usage by department — displays the group's headcount (e.g. `"Sales, 23 people"`). Any group smaller than the configured minimum suppresses the figure and returns only `"fewer than <N> people"`, never raw rows.
   - Combined filters are enforced identically: any filter or combination of filters that resolves to fewer people than `minimumGroupSize` is refused with the same suppression message so differencing two queries cannot isolate one person.
   - **Explicit exclusions:** a person's own self-service view (item 2) and per-person billing/quota usage (A2, AP7), which exist for cost accounting and quotas rather than learning or behavioral measurement.

## Alternatives

- **Policy-only prohibition with audit logging of manager lookups:** Insufficient; once a per-person query endpoint exists, downstream BI scripts or ad-hoc requests can misuse it, eroding employee trust. Enforcing absence of per-person queries at the store and capability boundary makes the promise verifiable in tests.
- **Allowing administrators to lower minimum group size below 5:** Breaks privacy for small teams where a 2- or 3-person average directly exposes an individual's discard or edit rate. Fixing the floor at 5 matches published industry privacy practice (Microsoft Viva Insights).

## Consequences

- `modules/models` (learning capture and traces), `modules/copilot` (pending-change labels), `modules/notifications` (attention metrics), and `modules/organization` (minimum group size) enforce aggregate-only queries and refuse any per-person lookup outside self-view and erasure across HTTP, MCP, and CLI.
- Admin › Apps › AI models › Learning presents regional legal duty confirmations (EU works councils, Japan APPI) before enabling content capture, and every aggregate metric honors `organization.privacy.minimumGroupSize` (default 10, floor 5).
- Recorded in [docs/requirements-business-plus.md](../requirements-business-plus.md) (`LRN-LOOP-*`, `PRV-BP-*`) and scheduled across `BP59` (`#1204`) and `BP64` (`#1209`).
