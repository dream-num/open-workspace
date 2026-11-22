# 0047 A group's settings are limits, and a person gets the strictest of their groups

Date: 2026-11-22. Status: proposed, by package W16 under [decision 0042](0042-agent-permissions.md); the owner may change it.

## Context

[Decision 0042](0042-agent-permissions.md) sets an agent's rules at four levels, the deployment, the organization, a group with administrators of its own and the person, with the strictest rule winning across the levels and across all of a person's groups, and keeps the rules as settings so that the configuration service's layers, locks, history and explanation serve them. The configuration service had no groups. A person is in several groups, so a layer of groups has several places at once, which no other layer has.

Google Admin applies a service's settings to configuration groups too, and settles a person in two groups by the order an administrator ranks the groups in. That fits preferences, such as a default, where there is no "stricter". It does not fit the agents' rules, where the owner asked that no group loosen another's.

The organization module, which keeps groups and their administrators, is needed by the authorization module, which asks for a person's groups; the directory of PE1, in the organization module, needs the authorization service in turn.

## Decision

1. **Groups are one layer of the configuration service, between the organization and the installation.** A setting declares the scope `group` to be set per group. The organization's administrators set it for any of its groups, and a group's administrators for their own group alone; the organization's locks hold for both.
2. **Only a limit is set per group.** A setting with the group scope and no `narrows` stops the server at start. Across a person's groups, the value in effect is the strictest: a switch off where any is off, the smallest number, of lists what all allow, and of a choice the one furthest along its options. A choice that narrows lists its options from the loosest to the strictest (allowed, ask first, forbidden).
3. **A group's lock wins for its members.** The first lock among a person's groups stops the layers below, and says which group set it.
4. **The explanation names each group apart.** `explain` gives every layer's part in the value, each group with whether its value applied or was looser, or locked out above; Admin and `admin.setting.explain` show it, and WA1's `copilot.policy.explain` will read it.
5. **The organization module reaches the authorization service late.** `AUTHORIZATION_LATER`, which the server binds, answers the service at the time of a call, so that the two modules do not need each other at start.

## Consequences

- A setting meant as a preference per group, such as a group's default language, waits for the ranked groups of Google's console; it is written under "Open" in [modules/organization/DESIGN.md](../../modules/organization/DESIGN.md).
- Every module gets the group layer by declaring the scope; WA1 builds the agent's policy on it without a function of its own.
- Settings kept for a group that is deleted stay in the store, unread, since nobody is in the group any more.
