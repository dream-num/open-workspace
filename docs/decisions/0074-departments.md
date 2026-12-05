# 0074 Departments as a tree inside one organization, separate IT and business roles, and ordered IT exceptions on groups

Date: 2026-12-05. Status: accepted, by the owner's decisions of 2026-12-05. Replaces the rule "No department tree: groups are what the standards carry" in [modules/organization/README.md](../../modules/organization/README.md). Amends [decision 0042](0042-agent-permissions.md) (the group administrator role is removed, the group layer holds IT exceptions in both directions with per-setting order, business roles have no say over policy, and settings declared as safety floors keep 0042's tighten-only guarantee).

## Context

Open Workspace previously modeled organizations as flat lists of members plus arbitrary groups, delegating policy narrowing to group administrators (`W16`, [decision 0042](0042-agent-permissions.md)). As organizations approach 300 people, administrators need hierarchical structure for policy inheritance, delegated administration, reporting, directory browsing and an org chart, while business teams need ordinary groups for projects, distribution lists and sharing without those business roles accidentally changing security policies.

On 2026-12-05 the owner compared Google Workspace's organizational units, Feishu's departments, Microsoft's administrative units and flat groups, and settled the model implemented in package `BP51`.

## Decision

1. **A department tree inside one organization.** The organization remains the data boundary. Collaboration across departments is never external: guest rules, external sharing limits and trusted-domain restrictions do not apply between departments.
2. **One primary department and any number of secondary departments per person.** Policy inheritance and delegated administration follow the primary department alone (as in Google's one organizational unit per user). Secondary departments count for directory browsing, finding people and automatic department groups (as in Feishu).
3. **Every department has an automatic group and an optional Chat space.** Each department maintains a system-managed group of kind `department` with two addressable forms — "this department" and "this department and below" (`include_descendants`, default `true`) — so every app gets department targeting wherever groups work. Administrators may optionally enable a department Chat space whose membership tracks the department.
4. **Department administrators are scoped IT roles.** They manage people (whose primary department is in scope), sub-departments, department settings (unless locked above), scoped reports/audits, department groups/spaces and sub-scope department administrators. They can never act on organization administrators, organization-wide locks, domains/SSO/SCIM, billing/storage pools, Takeout or retention holds. Revocation takes effect within 5 seconds.
5. **Flat organizations need no switch.** Without departments, everyone sits at the root and the workspace behaves as before. Central administration requires no department administrators; uniform policy uses organization-level locks.
6. **Business roles and IT roles are strictly separated.**
   - **Business roles** — group owners and managers (`BP25`), department heads, and Chat space managers — manage collaboration, membership (of unlocked groups), posting and approvals, and have **no effect on policy or permissions** (neither looser nor stricter).
   - **IT roles** — organization administrators and department administrators — are the only roles that set, loosen, tighten or lock policy.
   - **The W16 group administrator role is removed** in the same change (`BP51` step B): its capabilities (`organization.group.admin.*`), events (`organization.group.admin.added`, `removed`), Admin UI and tests are removed without compatibility shims before the first release.
7. **Policy resolution adds a `department` layer and ordered group exceptions (amending decision 0042).**
   - Layers become: `installation → organization → department (root to the person's primary department) → group → person`.
   - Locks at any layer stop every layer below (departments and groups included).
   - The `group` layer holds IT exceptions set by organization administrators on any group (or department administrators on department groups in their scope). An exception may override the department value in either direction (looser or stricter); when a person belongs to multiple groups with exceptions for the same setting, the administrator-defined per-setting order (`config.exception.order`) decides which group wins.
   - **Groups carrying an IT exception are membership-locked to IT.** The moment an IT exception is attached to a group, only administrators may change its members until the last exception is removed; its owners keep posting, description and mail controls.
   - **Safety floors keep 0042's tighten-only guarantee.** A setting declared as a safety floor (such as Workspace Agent rules for `external` or `destructive` acts) cannot be loosened by any layer below, exceptions included, and the strictest value still wins across groups.

## Alternatives

- **Google organizational units alone:** Clean single-parent policy inheritance, but cannot represent matrix membership (a person in two departments) or department heads for org charts and approvals. Adding secondary departments for directory/groups while keeping policy on the primary department combines Google's unambiguous policy model with Feishu's org structure.
- **Feishu departments alone:** Supports multi-department membership, but applying policies to every department a person belongs to creates conflicting policy trees and ambiguous delegated administration. Keeping policy and admin scope strictly on the primary department avoids ambiguity.
- **Microsoft administrative units:** Allows overlapping admin scopes independent of reporting structure, adding a second hierarchy alongside departments and groups for administrators to maintain. Scoping department administrators to subtrees of the department tree (with `include_descendants`) keeps one tree.
- **Flat groups alone (previous rule):** Keeps the schema simple, but forces administrators to rebuild hierarchy manually in groups, lacks inherited policy and org-chart structure, and mixes business group ownership with IT policy controls.

## Consequences

- `platform/server-core`'s configuration service gains the `department` layer, per-setting ordered group exceptions (`config.exception.order`), and safety-floor declarations; "where it comes from" names the department or ranked group that set or locked a value.
- `modules/organization` gains department tables, primary/secondary membership, heads, member profile fields (`title`, `manager_id`, `employee_id`, `cost_center`), scoped admin privileges (`workspace_admin_scopes`), automatic `department` groups, directory visibility by department, the org chart and Google-style `/Sales/East` CSV/SCIM import (`BP51`).
- W16's group administrator capabilities, events, Admin controls and tests are removed in `BP51` step B.
- `BP25` (Groups for Business), `BP31` (SCIM 2.0 and bulk import) and `BP50` (Contacts and Directory) build directly on this structure.
