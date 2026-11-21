# 0011 The file model is the platform's

Date: 2026-11-20. Status: accepted, by the owner. Settles the open parameter "Where the file model lives" of the [architecture](../architecture.md#21-decisions-and-open-parameters), before W4.

## Context

The architecture puts a domain's models into its contracts package (section 5), and W1's plan moved `platform/core/src/files.ts` to `modules/drive/contracts`. But the file model is used beyond Drive: the client core keeps files in the browser and draws every app's home page from them, the server core hands files to other modules through `Documents`, and every app that makes files (the seven editors today, an image or a video editor later) creates, saves and lists them. The dependency rules let both cores depend on `platform/core` only.

## Decision

1. **The file model stays in `platform/core`**: `WorkspaceFile`, the containers (folders, projects), the kinds, and the catalog rules (`planCreate`, `planUpdate`, `planSave` and the others), with what W4 and W5 add to them, such as a file's workspace and its access settings.
2. **What only Drive uses moves to `modules/drive/contracts`** when that package is made: the routes and wire types of uploads, conversion and the catalog import.

## Why not Drive's contracts

Both cores would then depend on Drive's contracts, which makes Drive a part of the platform in all but name, and an app that makes files would depend on Drive to describe its own files.

## Consequences

- `platform/core` holds one domain model besides the cross-cutting ones. A change to it is a change to a contract every app shares, made the way the [repository guide](../../AGENTS.md#several-agents-at-once) asks for contracts.
- `modules/drive/contracts` starts small, with Drive's own routes.
