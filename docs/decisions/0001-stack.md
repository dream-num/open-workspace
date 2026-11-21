# 0001 The stack: TypeScript throughout, running on Node

Date: 2026-11-20. Status: accepted. Fastify is in. Moving to Node 24 has not happened: the machines used for development and verification still run Node 22, and `engines` stays as it is until they change.

Later records add to this one: [0003](0003-requirements-baseline.md) confirms SQLite first against the requirements' recommendation of PostgreSQL, and [0004](0004-postgresql.md) makes PostgreSQL a supported choice at installation. [0005](0005-public-releases-only.md) allows only public releases, and [0006](0006-chat-and-meet-built-here.md) makes Rust the rule for what is heavy. The requirements also ask for dependency injection on the server, which this record did not foresee; the note on NestJS below explains why it has to be one without decorators.

## Decision

| Layer | Choice | Note |
| --- | --- | --- |
| Language | TypeScript | Page, server, scripts and MCP tools. Contracts are defined once in `shared/` and used by both sides |
| Page | React with Vite | Unchanged |
| Runtime | Node.js, the long-term support release | 22.12 or later is declared today; 24 is the target, in line with Univer's server examples and univer-workspace |
| HTTP framework | Fastify 5 | Replaced Express 5 |
| Validation and interface description | JSON Schema on the routes | Fastify validates input and serializes output with it and generates OpenAPI. MCP tool inputs are JSON Schema as well, so one definition serves two places |
| Database | SQLite only for now, with the path to PostgreSQL kept open | The same path the Univer Server SDK takes; see below |
| Native speed | Rust, through napi-rs into Node and through WebAssembly into the browser | Only after a bottleneck has been measured, and only behind a narrow interface |

## Why TypeScript throughout

- Page, server and MCP tools share one set of types. When an interface changes and one side does not follow, the type check says so at once.
- The Univer SDK's browser packages, server packages and headless runtime are all JavaScript. A server in another language could not use them.
- With several agents working in parallel, one language and one set of check commands keep handovers cheap.

## Runtime: Node, not Bun or Deno

Univer's server packages bring native modules (the SQLite adapter, the conversion engine), the collaboration transport attaches to Node's `http.Server`, and the server code relies on Node running TypeScript directly. Bun is faster for an API in pure JavaScript, but several public comparisons list native modules as only partly supported ([comparison table](https://tech-insider.org/en/bun-vs-nodejs-2026/), [runtime comparison](https://www.pkgpulse.com/guides/nodejs-runtime-comparison)), and that is exactly where we depend most. Bun was not measured here: its executable could not be installed in the development virtual machine. Before evaluating it again, confirm that Univer's server packages load on it.

## HTTP framework: Fastify

Measured once in the Linux virtual machine of the development computer (4 cores, Node 22.23.5, 64 connections, 5 seconds per case, load generator and server on the same machine, a single run; the numbers serve only to compare):

| Framework | Returning a piece of JSON (requests per second) | Parsing and answering a piece of JSON (requests per second) |
| --- | --- | --- |
| `node:http` alone | 85,395 | 52,925 |
| Fastify 5.12.8 | 80,032 | 46,442 |
| Hono 4.13.19 (`@hono/node-server`) | 75,629 | 44,451 |
| Express 5.3.0 | 16,968 | 13,326 |

Public measurements agree, with smaller gaps: in a set of tests on Node 24 from September 2026, Fastify and Hono were within 1% of each other at about 92,000 requests per second, and Express 5 at about 60,000 ([source](https://www.techplained.com/hono-vs-express-vs-fastify)).

Fastify and Hono are equally fast. Fastify was chosen for other reasons:

- We need Node's `http.Server`: Univer's collaboration transport and the MCP transport attach to it, and Fastify is built on it. Hono's strength is running the same code on Bun and on edge runtimes, which we do not use.
- Routes carry JSON Schema validation and serialization and produce OpenAPI. Storage, chat and mail mean many routes, which need this.
- Its plugin encapsulation matches our modules one to one: a module is a plugin, and its routes and hooks do not touch another's.

To be plain about it: the framework's overhead is not this project's bottleneck. Converting an Office file, drawing a cover or querying the database is orders of magnitude slower than the framework. The switch was for validation and interface description, and speed came along. univer-workspace still uses Express 5 with zod.

There were four routes at the time of the switch, so it was cheap; it would have been expensive after the storage routes, which is why it came first.

## Database: SQLite first, like the Server SDK

The Univer Server SDK uses SQLite by default, through the `libsql` driver, and also publishes a PostgreSQL adapter (`@univerjs-pro/collaboration-database-postgres`, 1.5.2). The workspace's own data takes the same path:

- **Everything is in SQLite now**, through the `libsql` the SDK already brings. No new dependency.
- **One folder, two files.** The SDK's collaboration data is in `.data/collaboration.sqlite`; the workspace's own data (file catalog, content, users, sessions, later chat and mail) is in `.data/workspace.sqlite`. They are separate because the SDK creates, upgrades and backs up its own database, and our tables would be caught up in that. The two are related only by file ids and need no transaction across them.
- **Uploaded bytes are on disk** (`.data/blobs/`), with only their description in the database, as the SDK does. An object store can replace the disk later.

To keep the way to PostgreSQL open, from the first table on:

1. Each module declares its own repository interface (which data it needs and how it changes), and the rest of the module uses only that. SQL appears only under `server/db/sqlite/`; another database is another implementation under `server/db/postgres/`. No ORM. univer-workspace is divided the same way.
2. Only what both databases have: text ids as primary keys, integer milliseconds for time, JSON stored as text, no reliance on SQLite's loose typing.
3. Tables are created and changed by numbered migration steps, one set per database, run at start.
4. A setting selects the database (`WORKSPACE_DATABASE`, only `sqlite` today). Switching also switches the SDK to its PostgreSQL adapter.

When to switch: several server instances must share one set of data, or so many people write at once that SQLite's single writer becomes the bottleneck. A single machine and a small team are well served by SQLite.

## Where Rust goes

Measure first, then replace, and replace behind an interface:

1. Write it in TypeScript and measure with real data.
2. Look for an existing engine. FFmpeg for video, libvips (`sharp`) for images, LiveKit or mediasoup for forwarding meeting media, PostgreSQL's own search or Meilisearch for full text. These are less work and more reliable than a Rust library of our own.
3. Only when nothing exists, write Rust: a native Node module through napi-rs on the server, WebAssembly in the browser.
4. In every case it sits behind a TypeScript interface whose other side does not know what implements it. That allows shipping with the slow implementation and replacing it later.

Expected places for native implementations: composing and encoding video, processing large images, parsing and indexing mail, calculating large sheets (which is Univer's own business).

## Not chosen

| Option | Why not |
| --- | --- |
| Bun, Deno | See above. Native module compatibility is a risk, and there is no reason to switch now |
| Hono | As fast as Fastify, but we do not use its portability, and we need Node's `http.Server` |
| NestJS | A layer of decorators and dependency injection. The server code runs without compilation, which rules decorators out; whatever container the server gets has to bind by tokens and factories |
| uWebSockets.js | The fastest, but it is not Node's `http.Server`, so neither Univer's transport nor the MCP transport can attach |
| An ORM | A module's own repository interface with hand-written SQL makes every query visible; each database gets its own implementation |
| PostgreSQL from the start | Local development and single-machine deployments would need one more service. SQLite runs from one file and is enough until several instances are needed |
