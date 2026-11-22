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
- Every tool carries the four annotations of the 2025-03-26 revision and later, from its capability (X4): `readOnlyHint` when its effect is `none`, `destructiveHint` when it is `destructive`, `idempotentHint` as the capability says, `openWorldHint` from `openWorld`. A capability that does not say whether it reaches outside is taken to, as MCP's own default has it; `pnpm check` keeps any in this repository from leaving it out. A tool's `title` and `outputSchema` are not set yet.

- **Toolsets** (X7, AGF-017, `toolsets.ts`). The address's `toolsets` parameter chooses what `tools/list` answers: `core` when absent, module toolsets by id or by the names people use (`files`, `documents`, `flows`, `people`), `admin`, or `all`; an unknown name is refused with 400 and the names there are. A tool is in its module's toolset, in `admin` when administrative, in the toolsets its definition names (`toolsets` in `platform/core/src/capability.ts`), and in `core` when `coreCapabilities` lists it. `tools/call` takes any tool the caller may use, listed or not.
- **Instructions and skills** (X7, AGF-018, `skills.ts`). `skills/instructions.md` and `skills/<name>/SKILL.md` are read once at start with `{{version}}` replaced by the server's version (apps/api reads it from the repository's package.json). The instructions go in `initialize`; the skills extension is declared as `extensions["io.modelcontextprotocol/skills"]`, and `skills/list` and `skills/get`, which the SDK does not know, are answered by the route before the SDK sees the request. Each SKILL.md is a resource, `skill://open-workspace/<name>/SKILL.md`, its digest and size in the listing computed from the bytes `resources/read` answers. Capabilities are written by id between backticks and shown as tool names over MCP and as commands on the command line (`hintFor` in the core).
- **Refusals** (X7, AGF-019). A `WorkspaceError` becomes `{ isError, content: [message and "Hint: …"], structuredContent: errorBody }`, its hint naming tools. A tool left out of MCP, not ready, or unknown is refused the same way.
- **Keys** (AGF-019, AGT-16). A command's tool takes `idempotencyKey`, added to its schema here and taken out before the pipeline, which keeps the answer under it for a day. A command called without one gets `mcp:<uuid>`, so that a cut answer continues from the kept answer.
- **Answers that fit** (AGF-020, `results.ts`). An answer whose text is over 100,000 characters (the limit Univer Workspace's MCP server uses) is cut; the cursor carries the call (id, input, key), where the part starts and a digest of the whole, so `workspace.result.continue` runs a query again or answers a command from its key, and refuses an answer that changed. A picture up to 1 MB is an image; a larger one is refused with a hint.

## Open

- The first clients to test against, and the protocol revision
- Which capabilities are `core`: the list in `toolsets.ts` stands in until each module names its own with `toolsets: ["core"]`; the list then goes
- Whether an MCP client keeps the `toolsets` query when it derives the resource it asks a token for (RFC 8707): the resource metadata names the address without it
- Binaries as download addresses: no capability answers with a file's bytes today (a file is read through its content route); a picture over 1 MB is refused rather than given an address, since a rendered picture is not kept
- Whether changes that cannot be undone, such as deleting a sheet with `office.sheet.reshape` or replacing a whole document with `office.doc.write`, are `destructive` for MCP clients, which would then ask before each; today only removals for good are (X4 kept every effect as it was)
