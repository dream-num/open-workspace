# 0008 Modules are put together by a small container of the host's own

Date: 2026-11-20. Status: accepted. Settles the open parameter "DI container" of the [architecture](../architecture.md#21-decisions-and-open-parameters).

## Context

The architecture asks for injection by typed tokens, bindings made explicitly by the entry, nothing matched by name, and checks at start that stop the server with the reason (DI-01 to DI-04). The server runs TypeScript by stripping types, which rules out decorators and with them most containers written for TypeScript. Two candidates were left: `@wendellhu/redi`, the container Univer already brings, used with factories only, or a small container in `platform/server-core`.

Package W3 needed four things from a container: modules that say what they need and offer in a manifest; every manifest checked before anything starts, with all the reasons at once; modules started in the order their needs give and closed in reverse, including when one fails to start; and each module limited to the services its manifest names.

## Decision

1. **The host has its own container**, in [platform/server-core/src/host.ts](../../platform/server-core/src/host.ts) and [module.ts](../../platform/server-core/src/module.ts). A token is a typed key with a description. The entry binds what no module provides (the repositories the database layer answers, and who is asking when there are no accounts); a module provides what its manifest lists under `provides`. A module's `services` answer only the tokens its manifest names.
2. **The manifest is the dependency graph.** The host plans before it starts anything: two modules with one id, a module built for another `PLATFORM_API`, a token two parties provide, a required token nobody provides, and a cycle each stop the server, and every problem is reported in one message.
3. **Services are made once per process.** A module provides an instance while it starts; there are no factories called per request and no scopes below the process. What differs per request or per workspace is passed in the `ExecutionContext`, never held by a service (DI-03).
4. **Univer's `redi` stays inside the Office module**, where Univer uses it for its own plugins (CORE-04). The workspace's modules do not use it.

## Why not redi

`redi` resolves services lazily, when they are first asked for, so a missing dependency shows up at the first request that needs it rather than at start; DI-02 asks for the start. Its graph is built from registrations, so the reasons the host gives would have to be rebuilt from the manifests anyway. Its identifiers and injection by constructor parameter are meant for decorators, which the server cannot use; with factories only, what remains of it is little more than a map. And it would make every module's server side depend on a library whose versions follow Univer's, not ours.

## Consequences

- About 120 lines of our own to keep, tested in `platform/server-core/src/host.test.ts`.
- A service that needs a fresh instance per request or per workspace is not offered by the container. When one is needed, a module provides a factory as its service, and the decision is reconsidered if that becomes common.
- A module's manifest carries only what the host needs today: id, version, platform, requires, optional, provides. Configuration, admin contributions, events, resource types and migrations join the manifest with the packages that use them (W6, W7, D1).
