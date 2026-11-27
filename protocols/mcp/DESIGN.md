# MCP adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/protocol-mcp`: the endpoint, the tool list built from the registry, paging, list-change notices, tasks.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
function toolName(capabilityId: string): string;      // "drive.file.list" -> "drive_file_list"
function listTools(context: ExecutionContext, cursor?: string): Promise<Page<Tool>>;   // only what this caller may discover
```

## How it works

- A tool appears when its module is loaded, enabled, configured and ready and the caller is authorized.
- A scope on a tool is not permission on what a call names; that is checked per call.
- The protocol revision supported is stated and tested; the endpoint answers 401 with where to authorize, as the specification's authorization profile says.
- Every tool carries the four annotations of the 2025-03-26 revision and later, from its capability (X4): `readOnlyHint` when its effect is `none`, `destructiveHint` when it is `destructive`, `idempotentHint` as the capability says, `openWorldHint` from `openWorld`. A capability that does not say whether it reaches outside is taken to, as MCP's own default has it; `pnpm check` keeps any in this repository from leaving it out. A tool's `title` and `outputSchema` are not set yet. Toolsets, the server's instructions and structured errors (X7) add to `toolsOf` and the handlers in `mcp.ts`; nothing here needs to change for them.

## Open

- The first clients to test against, and the protocol revision
- Whether changes that cannot be undone, such as deleting a sheet with `office.sheet.reshape` or replacing a whole document with `office.doc.write`, are `destructive` for MCP clients, which would then ask before each; today only removals for good are (X4 kept every effect as it was)
- X9: the report in `pnpm check` of parts that declare settings or administrative capabilities and ship no skill (13 parts at first: automation, calendar, chat, drive, exchange, files, knowledge, localization, nextcloud, notifications, sites, todos, translation) is not a failure. When it becomes one, and whether a part with a single setting needs a runbook of its own, is the owner's to say.
- X9: a skill for administrators is told to anyone who may administer the organization, an app given `administer` included, whether or not the organization opened administration to programs (`workspace.mcpAdministration`): the runbooks hold no secret and say so when their capabilities are not offered. Whether they should be withheld from MCP while administration is closed is open.
- X9: the skill for Feishu and Lark comes with their connector, from another package; its name is that package's.
