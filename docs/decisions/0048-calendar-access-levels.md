# 0048 Calendars are shared through the authorization service, at Google Calendar's four levels

Date: 2026-11-22. Status: accepted. Builds on [0029](0029-calendar-and-todos.md).

## Context

COM-07 asks for read-only calendars, free and busy visibility and visibility of details as three different answers, and AT-36 for a call to a calendar that allows only free and busy to leak no details. AUTH-13 asks every domain to use the one authorization entry. Google Calendar offers four levels to a person or group: see only free/busy, see all event details, make changes to events, make changes and manage sharing; and one for the whole organization, free/busy by default in Google Workspace.

The authorization service decides by roles (viewer, commenter, editor, manager) on registered resource types. It has no role below viewer, and its policy for sharing with every member is the files' (`authorization.shareWithMembers`).

The alternatives:

1. A sharing table of the calendar's own, beside the authorization service: simple, and a second answer to "who may" that the live channel and the audit would not know.
2. A fifth role in the core, below viewer: it changes a contract every module uses, and Drive's Share dialog and settings would have to learn it.
3. Two resource types in the authorization service, one for what is in a calendar and one for when it is busy, and the organization's level as the calendar's own setting given from its resolver.

## Decision

The third. `calendar.calendar`: viewer sees every detail, editor makes changes to events, manager also manages sharing; the owner is the calendar's. `calendar.freebusy`: a viewer sees when the calendar is busy; its resolver gives anyone with a role on the calendar the same role here, so a person never has less free and busy than detail. What members of the organization see without a grant is the calendar's `organizationAccess` (`none`, `freeBusy`, `details`), set when it is made from the organization's setting `calendar.organizationAccess` (Google Workspace's default, free and busy) and changed by those who manage it; the resolvers give it to members as a role, never to guests. Sharing with someone sets one grant on one of the two types and removes the other. Only those who manage a calendar share it, whatever the files' setting for adding people says.

## Consequences

- The live channel sends a calendar's events to those who may read its details, and the audit and `authorization.access.changed` see calendar sharing like any other.
- Free and busy answers carry spans only, and a calendar's events are refused, not trimmed, to someone who may see only that it is busy.
- An event's guests see that event whatever the calendar allows them; an invitation gives no access to the files it names.
- A group or a person gets one level; the organization's level is a setting of the calendar, not a grant to all members, so the files' policy on sharing with every member does not apply to calendars.
