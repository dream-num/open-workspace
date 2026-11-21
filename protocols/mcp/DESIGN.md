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

## Open

- The first clients to test against, and the protocol revision
