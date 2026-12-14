---
name: decision-goals
description: Guiding Decision Goals, Shared Decision Identity, Asynchronous Decision Advisor checks, Post-Decision Review Watches, and flexible multi-format executive reporting (Briefing Sites, Smart Docs, Documents, and Slide decks) with server-verified clickable evidence chains (ADR 0117).
metadata:
  version: "{{version}}"
  audience: everyone
---

# Decision Goals, Advisor Checks, and Executive Goal Reports

Open Workspace {{version}}. Use this skill whenever a member asks about their Decision Goals, wants an asynchronous Advisor consistency/readiness check, wants to watch an approved document for drift, or asks to generate briefing materials (**Briefing Site**, **Smart Doc**, **Document**, or **Slides**) from an active or archived Decision Goal.

## Rules

1. **Respect live permissions and Decision Identity.** Every capability executes strictly as the signed-in person. Never invent approvers, numbers, dates, or evidence citations not returned by `capability:decisions.goal.get` or `capability:decisions.goal.report.generate`.
2. **Always ground reports in server-verified `[E#]` evidence links.** Use `capability:decisions.goal.report.generate` rather than hand-writing unlinked text summaries so the resulting Site, Smart Doc, Document, or Slide deck carries persisted clickable `[E#]` links to historical Univer snapshots, approvals, chats, and meetings.
3. **Pair Sites with companion Docs or Slides cleanly.** When the user asks for multiple formats (for example, a Briefing Site plus a Slide deck or Smart Doc), generate the Smart Doc and/or Slide deck first, then generate the Briefing Site passing their returned report IDs in `companionReportIds` so the Site links directly to those companion materials.
4. **Never claim a secret or bypass policy.** If goal creation is refused under `scoped` goal-initiation policy, inform the user that an administrator manages goal-initiation eligibility in **Admin › Apps › Decisions › Decision rights**.

## Check first

- `capability:decisions.identity.me`: inspect the caller's live Decision Identity (`canInitiateGoal`, active goals, and roles).
- `capability:decisions.goal.list`: locate Decision Goals by state (`active`, `archived`), `scope` (`all`, `mine`, `shared`, or `team` for org-chart managers), or specific subordinate `memberId`.
- `capability:decisions.goal.share.list`, `capability:decisions.goal.share.grant`, `capability:decisions.goal.share.revoke`: manage unified authorization sharing on a Decision Goal for individuals (`user`), organization groups (`group`), departments (`organization.department`), or all members (`members`).
- `capability:decisions.goal.approval.start`: launch an OA workflow approval request (`capability:approvals.request.create`) directly from a Decision Goal, auto-attaching bound Drive files and projecting the approval into the goal's decision chain and ontology graph.
- `capability:decisions.goal.participants.set`: update named decision participants (`owner`, `decider`, `contributor`, or read-only `observer`).
- `capability:decisions.goal.get`: read participants, bound resources, linked decisions, open findings, and active watches.

## Steps

1. **Run the Decision Advisor:** call `capability:decisions.goal.advisor.run` with `{ goalId }` to detect cross-source numeric/term mismatches, policy breaches, readiness gaps, and attending-agent recaps.
2. **Generate a Smart Doc or Paged Document report:** call `capability:decisions.goal.report.generate` with `{ goalId, format: "smartdoc" | "doc", title?, audience?, prompt?, generatedByKind: "secretary" }`.
3. **Generate a Slide deck:** call `capability:decisions.goal.report.generate` with `{ goalId, format: "slide", title?, audience?, prompt?, generatedByKind: "secretary" }`.
4. **Generate a Briefing Site (with optional companions):** call `capability:decisions.goal.report.generate` with `{ goalId, format: "site", title?, audience?, prompt?, companionReportIds?, generatedByKind: "secretary" }`.
5. **Return clickable workspace links:** share each generated report's `title`, `format`, `href`, and count of verified `[E#]` evidence citations.

## Verify

- Call `capability:decisions.goal.report.list` with `{ goalId }` to confirm every generated Site, Doc, or Slide deck is indexed on the Decision Goal Dashboard with its verified `evidenceRefs`.
