# 0090 Drive search: one query line, a results page in the address, and content search beside it

Date: 2026-12-10. Status: accepted (DS1). Extends [decision 0031](0031-knowledge.md).

## Context

Until DS1, typing in the Drive header filtered the names of the files already on the page, and Enter opened a dialog that searched content across every module (`knowledge.search`). The two were different screens with different filters, nothing of a search was kept in the address, and programs could ask `drive.file.search` for names only. Google Drive, which the default client follows ([references](../ui/references.md)), answers the same box in one way: a card under the box with filter chips, recent searches and suggested files; Enter opens a results page at `/drive/search?q=…`, whose chips (Type, People, Modified, Location, Title only, …) write operators into `q` (`type:`, `owner:`, `after:`, `is:starred`, `title:`). Searching across Gmail, Chat and Calendar is offered apart, as an AI overview whose sources do not change the Drive search ("Settings don't affect Drive searches"). The requirements say global search collects results by module and never assumes that all data is in Drive.

## Decision

1. **One query line, in `platform/core/src/file-query.ts`.** The page's chips, its address, Advanced search, `drive.file.search` (`q`, and each filter as a field that wins over `q`), the CLI and MCP all read and write the same line, so what a person filters and what a program asks find the same files. Operators follow Google Drive's where Drive has one (`type:`, `owner:`, `-owner:me`, `after:`, `before:`, `is:starred`, `is:trashed`, `title:`); where the workspace has a place Drive names otherwise, the word is the workspace's (`in:my-files`, `in:shared-with-me`, `in:shared-drives`, `label:`). An operator that is not understood stays a word, so nothing typed is dropped. `after:` holds the day it names and `before:` ends as its day begins, in the reader's time zone.
2. **Enter opens a results page at `#/search?q=`.** Typing suggests up to five files by name in a card under the box and leaves the page behind as it was, as the reference product does. A search can be reloaded, shared and gone back to.
3. **Drive search looks inside files of Drive too.** The results page finds the words in names by the rules of each language (`platform/intl`) and inside files through `knowledge.search` limited to Drive's files, within what the person may read (AUTH-09). The server's `drive.file.search` keeps to names; its description sends programs to `knowledge.search` for content, rather than one module reaching into another's index.
4. **Content across the workspace is a button beside the results, not Enter.** "Search inside files across the workspace" opens the existing content search with Drive selected and the workspace one choice away, the place the reference product gives its AI overview.

## Alternatives

- **Keep filtering names in place while typing.** Fewer tests change, but the page jumps on every key, nothing is kept in the address, and the filters of the page and of programs stay apart.
- **Server-only search for the page.** The page already holds the person's whole catalog and filters it by the same functions; paging through `drive.file.search` becomes necessary only for catalogs a browser cannot hold, and the query line already serves both.
- **Google's operator words only.** Drive has no operator for the workspace's shared drives or labels; inventing look-alikes would read as Google's and behave otherwise.

## Consequences

- Tests that typed and expected the list to change now press Enter.
- People, Source and To do chips of the reference product are partly offered: People filters by owner; Creator, Shared by and Shared with need sharing facts the page does not hold, and Source and To do need ports to Mail, Meet and Approvals. Each is recorded in [the interface record](../ui/drive.md#search) until a package brings it.
