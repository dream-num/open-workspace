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
- The server's skills come from the registry every part adds to (X9). The owner's direction of 2026-11-26, recorded on [issue #473](https://github.com/dream-num/open-workspace/issues/473#issuecomment-7215060626): every configuration the workspace offers has a skill, so that an administrator's Copilot can operate it. So `pnpm check` (scripts/skills.mjs) fails unless every setting and every administrative capability is named, as `setting:<key>` or `capability:<id>`, by some runbook for administrators, whose sections are not empty, whose steps name what they call or set and whose Rules state the three rules; an item no runbook needs to name is exempted there with its reason. A skill for everyone, a variable named in prose and a part's runbook that names none of its items cover nothing. A runbook may cover what another part declares when that is where it is set up: the files module's upload limit is in Drive's, the push services' settings beside the workspace's own mail in the notifications folder, which the outbound module adds.

## On-demand agent profile

Connect to `/workspace-api/mcp/agent` or select `?toolsets=agent` for four stable tools. Existing connections keep their native toolsets, resources and continuation cursors. The compact profile advertises the dispatcher conservatively because the target can be a command. Clients should inspect the requested effect before proceeding.

1. Call `find_workspace_tools` with a query or `*`. The directory returns names, effects and short descriptions. Follow `next` as `offset`.
2. Call `describe_workspace_tool` with an exact name. A large definition is returned in pieces. Repeat the same request with the next offset and concatenate the pieces before parsing.
3. Call `call_workspace_tool` with the name, input and an optional idempotency key. Ask for a record page with `page`. Use native operations for pictures and downloads.
4. Call `read_workspace_context` with source `skills` for the directory, a returned skill source for the instructions, or a result source for a further page. Preserve the query and time filters when advancing the offset.

## Open

- The first clients to test against, and the protocol revision
- Whether changes that cannot be undone, such as deleting a sheet with `office.sheet.reshape` or replacing a whole document with `office.doc.write`, are `destructive` for MCP clients, which would then ask before each; today only removals for good are (X4 kept every effect as it was)
- X9: a skill for administrators is told to anyone who may administer the organization, an app given `administer` included, whether or not the organization opened administration to programs (`workspace.mcpAdministration`): the runbooks hold no secret and say so when their capabilities are not offered. Whether they should be withheld from MCP while administration is closed is open.
