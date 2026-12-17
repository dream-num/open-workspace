# 0120 Link collaboration groups to Chat spaces

Date 2026-12-17. GRP-001, CHAT-003 and CHAT-004. Decision stages: discuss and review.

## Decision

A group owner, manager or organization administrator may link a collaboration group to a space they manage. A new space requires the same Chat creation checks. Groups does not open a room by default. Department spaces remain managed by the department tree. Policy groups have no collaboration surface.

A Chat space can have direct members, pending invitations and multiple group sources. Chat stores the last expanded membership of each source and tracks which admissions it owns. On each directory change the worker compares the union with the current roster. A direct member who joins and leaves a group keeps their access and existing history grant. A group-only member loses access when the last source goes away with removal enabled. Turning off removal retains those people as direct members. An explicit unlink uses the same rule. Stopping exclusive sync releases its roster to direct membership. Cancelling a link leaves the room and messages intact.

Exclusive sync requires a single source and a manager in that group. It lists everyone who would lose access or a pending invitation and requires a separate acknowledgement. The service checks the preview against the current roster, group, caller, room and policy at confirmation. Membership updates use the existing Chat invitation, history, external user, role and provider paths. The committed change event lets the worker retry provider delivery. Readers see a source name only when they can discover the group and inspect membership.

## Alternatives and consequences

Copying a roster once would leave former members in the room indefinitely. Replacing the full roster on every update would evict independent collaborators and could change the history they can read. Per-space records keep the provenance next to the Chat membership it explains. A nested group can affect several parents, so the worker refreshes the linked spaces in the organization and caches each group's expansion for that delivery. Future directory changes propagate asynchronously.
