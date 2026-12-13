# 0005 Only publicly released packages

Date: 2026-11-20. Status: accepted.

## Context

The supplement on Copilot and Sites builds the binding between a page and a sheet on "Univer's existing two-way binding". The implementation the univer-workspace product uses for that is Univer's HTML View SDK (`@univerjs-labs/html-view`, `html-view-renderer`, `binding-engine`). It is a pre-release on Univer's insider registry. It is not on the public registry and is not installed here.

Asked whether this project may use that registry, the owner of the project decided that it may not.

## Decision

1. Use released versions from the public registry by default. Do not commit copies of unpublished packages.
2. The owner approved one exception on 2026-12-13 for frequent integration with published Univer Insiders. Pin the Web, CLI and Collaboration SDKs to the same exact version across the root and covers installs. Only the three existing SDK scopes may use the Univer Insider registry. The PDF binding follows the version required by exchange-node. This exception does not cover the Labs packages.
3. **What exists only unpublished is built here on the public interface, or waits.** The binding between a site and a sheet is built here, on Univer's public API. The pages of the owner's `workspace-dev` repository are the reference for how it should work. A reference is read for its design; it is not a dependency.
4. **The contract is ours either way.** `DataBinding` and `BindingProvider` are this project's ([design/sites.md](../design/sites.md)). If Univer publishes its binding SDK as a release, using it behind that contract is a new record.

## Consequences

- Insider builds also need access to the Univer Insider registry. No credentials are stored in the repository.
- The work for bound sites is larger: it includes the part that connects a page's elements to a sheet, in both directions. [design/sites.md](../design/sites.md) splits it: first on the server, with the headless Univer that is already installed, then in the browser once the collaboration write path (W8) is there.
- Run `pnpm update:univer <exact-version>` after all SDKs publish. This updates the two lockfiles, the headless override, the PDF binding and the SDK metadata used in exports. Run `pnpm install --frozen-lockfile` and `pnpm verify` before merging. Check that headless-univer still needs the cover renderer only in its declarations.
