# 0005 Only publicly released packages

Date: 2026-11-20. Status: accepted.

## Context

The supplement on Copilot and Sites builds the binding between a page and a sheet on "Univer's existing two-way binding". The implementation the univer-workspace product uses for that is Univer's HTML View SDK (`@univerjs-labs/html-view`, `html-view-renderer`, `binding-engine`). It is a pre-release on Univer's insider registry. It is not on the public registry and is not installed here.

Asked whether this project may use that registry, the owner of the project decided that it may not.

## Decision

1. **Every dependency comes from a public registry, at a released version.** No private or insider registry, no pre-release or development build, no copy of an unpublished package kept in the repository.
2. **Univer stays as it is**: one exact public version for all `@univerjs/*`, `@univerjs-pro/*` and `@univer-cli/*` packages. The initial version was 1.5.2. The current pin is in the [package manifest](../../package.json).
3. **What exists only unpublished is built here on the public interface, or waits.** The binding between a site and a sheet is built here, on Univer's public API. The pages of the owner's `workspace-dev` repository are the reference for how it should work. A reference is read for its design; it is not a dependency.
4. **The contract is ours either way.** `DataBinding` and `BindingProvider` are this project's ([design/sites.md](../design/sites.md)). If Univer publishes its binding SDK as a release, using it behind that contract is a new record.

## Consequences

- Anyone can install and build the project with public access, and CI needs no credentials for packages.
- The work for bound sites is larger: it includes the part that connects a page's elements to a sheet, in both directions. [design/sites.md](../design/sites.md) splits it: first on the server, with the headless Univer that is already installed, then in the browser once the collaboration write path (W8) is there.
- The rule is worth a check: that the lockfile resolves only from the public registry and that no Univer package is a pre-release. It is not written yet.
