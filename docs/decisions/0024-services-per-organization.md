# 0024 Each organization turns services on and off; administration reaches MCP only where opened; the tool list is paged by name

Date: 2026-11-21. Status: accepted.

## Context

W9 finishes what programs need after K1: per-organization enablement (EXT-11, MCP-02, MCP-04; AT-28, AT-29), the tool list in pages (MCP-06, AT-38), administration kept from outside MCP clients unless opened (ADM-06, AT-50), and work an app asked for that runs later (AG-04, AT-13). Each had more than one way to be built:

- where an organization's choice of services lives: a table and a capability of their own, or a setting of the configuration service;
- who knows which modules cannot be turned off: a list in the platform or the server's entry, or the modules themselves;
- what a page of tools is ordered by and what its cursor holds: the order modules registered in and an index, or the tools' names and the last one listed;
- how a client learns that the list changed: list-change notifications, which need a session and a stream, or a list made again for each request with old calls refused;
- how a task re-checks an app: the token, which runs out within the hour, or the grant.

## Decision

1. **An organization's services are a setting.** `workspace.servicesOff`, a list of module ids an organization's administrators set, live, through the configuration service like every other organization setting: changed against the version read, with its history and its locks. Admin › Apps › Overview turns a service on and off with `workspace.module.turn`, which writes that setting. A table of its own would have duplicated versions, history and locks.
2. **The platform asks, everywhere.** The registry (`not_enabled` in the catalog and refused), the queues (a task of the module stops at its next attempt), the events (its subscribers are not handed the organization's events), each module's own `allow` and `isOn` (the host gives each module a context of its own), and the page (the session says which services are off, and their apps leave the launcher).
3. **Modules say they are essential.** A manifest's `essential: true` keeps a module on whatever the setting holds: Accounts, Organizations, Permissions, Admin and Drive say so. A list in the platform would have named domains.
4. **Pages of tools by name, with the last name as the cursor.** `tools/list` answers 50 at a time, sorted by name; the cursor is opaque to clients and holds the last name listed, so a page asked for after tools came or went starts where the last ended, with nothing listed twice and nothing that stayed skipped. The registration order would have shifted under an index as modules were turned on and off.
5. **No list-change notifications.** The endpoint stays stateless, as it was built to work behind a proxy and on several servers. The list is made again for each request from the organization's services and the token, and a call of a tool that went is refused with the reason (MCP-04 allows this when a client has not subscribed).
6. **Administration is marked, and opened per organization.** A capability marked `administrative` (settings, members, groups, which apps may be used, turning services on and off, the reports) is served over HTTP and reaches MCP only where the organization set `workspace.mcpAdministration`. Opened, each call is still checked as the person and the grant, which needs `administer` for an administrator's rights (decision 0023).
7. **A task keeps the grant, not the token.** A task an app asked for keeps the grant's id; before each attempt the worker asks the identity module what the grant lets the app do now (`Identity.delegation`): taken back, the app blocked or the person gone, the task ends as refused and does nothing more. Its scopes are what the call had, narrowed to what the grant allows now. A capability declared `execution: "task"` is handed to the queues once it was checked, and its task runs it through the way it was asked, so the channel is checked again too.

## Consequences

- `platform/server-core` gains `organizationSettings`, `modulesOff` for the registry, the queues and the events, `HostContext.of(module)` with `isOn`, `turnedOffReason`, `Identity.delegation`, `RegistryOptions.defer`; `CapabilityDefinition.administrative` and `ModuleManifest.essential` are added to the contracts; `Session.servicesOff` tells the page; `AppManifest.service` names the module an app is a service of.
- The audit log keeps the app a call came through (`delegation`, migration 12), and a task the grant it came through (migration 11).
- Turning a service off does not undo what it did: mail sent stays sent, files made stay made.
- The command line, `apps/cli`, is an app like any other: it signs in with a device code and calls capabilities over HTTP.
- Approval policies for administration over MCP (ADM-06) and notifications when the list changes are still open.
