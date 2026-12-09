---
name: admin-calendar
description: Setting up Calendar for an organization - the business calendars of the organization and its resources (working days and hours, public holidays, the organization's own days off and shifted working days) in versions that never change, comparing a change before saving it, and what invitations by mail depend on. For an administrator's agent; read it before saving a business calendar.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Calendar for an organization

Open Workspace {{version}}. Use this when an administrator wants the workspace to know the organization's working days: for deadlines counted in working days, for flows that run on working days, for a meeting room's or another resource's own hours. A business calendar is saved in versions: each change is the next version, the earlier ones stay as they were, and nothing worked out with an earlier version is rewritten. People's own calendars and events are theirs and are not administered here; their working hours are their own.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so: Admin has no page for business calendars, so the administrator runs the same steps themselves from the command line (`open-workspace calendar businesscalendar save` and the others) or over HTTP, with the rules you wrote.

## Check first

- `capability:calendar.businesscalendar.list`: the business calendars there are, the organization's and its resources', each at its newest version with its working days, hours, holidays and exceptions.
- `capability:calendar.businesscalendar.get` with its `id` (such as `company`), and a `version` to read an earlier one.
- Ask the administrator for what the calendar should say, and where its public holidays come from (a government's list, a provider's): you do not know a country's holidays for a year from memory, and none is fetched for you.

## Steps

1. **Write the rules**: `timeZone` (an IANA zone, such as `Asia/Shanghai`), `workingDays` (Monday is 1, Sunday 7), `hours` (segments such as 09:00 to 12:00 and 13:00 to 18:00), `holidays` (each a date and a name), with `holidaySource` naming the list and its edition, and `exceptions`, the organization's own days, which win over the week and the holidays: a day off, or a shifted working day with its hours and a `reason`. `effectiveFrom` and `effectiveUntil` bound them where they hold only for a time.
2. **See what it moves first**: `capability:calendar.businesscalendar.compare` with the `id`, the `version` it is made from and the new `rules`, and any deadlines counted in working days: it answers the days that are worked under one and not the other, and each deadline's date under both. Read the answer to the administrator.
3. **Save it** on their word: `capability:calendar.businesscalendar.save` with the `id`, the `rules` and `expectedVersion`: 0 for a new calendar, with its `name` and its `owner` (the organization by default, or a resource with its id), else the version the change was made from, with a `note` that says why.

## Outside the workspace

The list of public holidays and the organization's own days off are the administrator's to bring, from the source they trust; name it in `holidaySource`. Nothing else is outside.

Invitations reach people's mailboxes only where the organization's own mail leaves (skill `admin-workspace-mail`) and `setting:notifications.mail.enabled` is on (skill `admin-notifications`); without them invitations are still in people's notifications and calendars.

The default event notification lead — also used by a Chat space agent when reminding a thread before a scheduled meeting — is `setting:calendar.defaultReminderMinutes` (10 minutes by default, matching Google Calendar). Automatic Open Meet video conferencing for new events with guests is controlled by `setting:calendar.defaultConferencing` (`false` by default). Organization toggles for member features are `setting:calendar.workingLocationEnabled` (`true` by default), `setting:calendar.timeInsightsEnabled` (`true` by default), and `setting:calendar.eventsFromMail` (`true` by default; members may also opt out at user scope unless locked). Change any of them with `capability:admin.setting.change`.

## Buildings, rooms and bookable equipment

Manage organization buildings and bookable conference rooms or equipment in Admin › Apps › Calendar resources or via capabilities:

- Buildings: list with `capability:calendar.building.list`, create with `capability:calendar.building.create`, update with `capability:calendar.building.update` (using `expectedVersion`), and delete with `capability:calendar.building.delete`.
- Conference rooms and equipment: list with `capability:calendar.resource.list`, create with `capability:calendar.resource.create`, update with `capability:calendar.resource.update` (using `expectedVersion`), and delete with `capability:calendar.resource.delete`. Check live slot conflicts with `capability:calendar.resource.availability`.

## External calendar providers (coexistence)

Connect external calendar providers (Google Calendar, Microsoft 365, and CalDAV) in Admin › Apps › Calendar so members' outside meetings hold Part K attention cards, show as busy in workspace scheduling without storing event details, and optionally accept write-back of workspace review meetings when both organization and member opt in:

- Inspect providers and configured connections with `capability:calendar.provider.list`.
- Create a provider connection with `capability:calendar.provider.create` (never ask the administrator to type a `clientSecret` into chat — direct them to Admin › Apps › Calendar for secrets).
- Update endpoint URL, enabled state, declared abilities, or organization write-back permission (`orgWriteAllowed`) with `capability:calendar.provider.update`.
- Remove a provider connection (and revoke its linked member credentials and busy-span cache) with `capability:calendar.provider.delete` after confirming with the administrator.

## Verify

- `capability:calendar.businesscalendar.get` with the `id`: the new version with the rules as saved.
- `capability:calendar.businesscalendar.compare` between the version before and the new one: the days that changed, as agreed.
- `capability:automation.schedule.preview` with the calendar shows when a schedule that keeps to it would run. Say that you did not check the holidays against their source.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `conflict` on save | Someone saved a version since it was read: read it again, compare again, save from the new version |
| `invalid_input` | A date, a time or a zone is not in its form, or a new calendar has no name: the message says which |
| The save is not among your tools | It is served over HTTP and the command line, and over MCP only where administration is opened to programs; it is not a step of flows. See rule 5 |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

There is no removing a version, and none is needed: save the rules of the version before as the next version, from `capability:calendar.businesscalendar.get` with that `version`. What was worked out with a version stays as it was.
