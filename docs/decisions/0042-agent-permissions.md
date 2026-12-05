# 0042 What an agent may do is set at four levels, each above the next, and the strictest rule wins

Date: 2026-11-22. Status: accepted, by the owner's request and answers of that day; amended on 2026-12-05 by [decision 0074](0074-departments.md) (department layer added, W16 group administrator role removed, group layer holds ordered IT exceptions, safety-floor settings retain the tighten-only guarantee).

## Context

[Decision 0032](0032-workspace-agent.md) gave the Workspace Agent three levels of autonomy, chosen by its person under a ceiling or a fixed level an organization sets for everyone or a group. The owner asked for more: administrators set what agents may do, each person configures their own agent within that, and "each level of administrators above has the greater priority". Asked, the owner chose four levels, the deployment, the organization, a group with administrators of its own, and the person; and that when a person's groups differ, the strictest rule wins.

The organization module has groups but no administrators of a group; the configuration service already composes hard limits and preferences separately, with locks and narrowing (CFG-04, [decision 0012](0012-settings-and-secrets.md)); the authorization service answers what the agent's person may do (W5); the agent's runtime asks before every tool call ([decision 0041](0041-agent-runtime-pi.md)).

## Decision

1. **Four levels, each setting the room for the one below.** The deployment's administrators, the organization's administrators, a group's administrators, and the person. A rule at a level is either a ceiling (the most the levels below may allow) or fixed (locked: the levels below cannot change it); a level may narrow what is above it, never widen it. A group's administrators are delegated by the organization's administrators for that group, and manage the agent rules of its members within the organization's locks (package W16).
2. **The strictest wins.** Across the levels, and across all the groups a person belongs to, the effective rule is the strictest one: forbidden is stricter than ask first, ask first stricter than allowed; for limits, the smallest; for lists of what is allowed, what all of them allow. Nothing a person sets can make the agent do what any level above forbids.
3. **One policy, in the configuration service.** The agent's rules are settings of the Copilot module under one key per rule, so the configuration service's layers, locks, versions, history and "where it comes from" serve them unchanged. What the rules govern:

   | Rule | Values |
   | --- | --- |
   | Autonomy, for the agent and each routine | Suggest, For me, For me and others by my rules (WSA-011) |
   | Proactive mode, working hours, routines allowed | On or off; hours; a list |
   | Each app the agent may use | Off, read only, may change |
   | Each kind of act, by a capability's effect | For `none` (reading), `write`, `external` (leaves the workspace) and `destructive`: allowed, ask first or forbidden |
   | Toward whom | Only its person's own things; people of the organization; outside |
   | Speaking for its person | Chat, mail, invitations, comments: allowed, ask first or forbidden |
   | Flows and outside connections | Which it may run, which it may propose |
   | Spending | A daily budget; the models' data boundaries of A2 |
   | Memory | Kept or not, and for how long |

4. **Checked at every call, before anything runs.** The agent's tool gate computes the effective rule for the capability about to be called, after its access has been cut to its person's (WSA-002): allowed runs; ask first becomes a proposal to the person, or to an administrator where a rule names one; forbidden is refused with the rule and the level that set it. A change of a rule applies to the next call, also inside a run already going, and a refusal is audited with the rule that made it.
5. **Explained.** A person's agent settings and the Admin pages show each rule in effect, the level that set it and whether it is locked, and `copilot.policy.explain` answers the same for a program.
6. **An organization's own agent comes later** (package WA5): one agent of the organization, with a service account, a face and a persona its administrators set, in shared spaces, Chat channels and the company home. Its rules are set by the deployment and the organization alone, and it holds only the grants its administrators give it.

## Consequences

- `modules/organization` gets group administrators, a role on a group the organization's administrators give and take, with capabilities and events (W16, before WA1).
- WA1 builds the policy, its composition and its explanation; WA2's gate asks it before every call.
- The configuration service is used as it is; if composing "strictest across groups" needs a function it lacks, WA1 adds it there in a commit of its own, for every module.
- The Workspace Agent supplement gets WSA-060 to WSA-066 and WSA-005, and scenarios WAT-22 to WAT-28.
