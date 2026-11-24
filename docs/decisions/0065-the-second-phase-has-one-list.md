# 0065 What is left to the second phase is kept in one list; the cloud run of shared storage joins it

Date: 2026-11-24. Status: accepted, by the owner's answer of that day. Adds to [decision 0064](0064-load-figures-wait-for-the-second-phase.md).

## Context

Shared storage (N1) is built: `BlobStorage` on the data directory and on an S3-compatible store, Drive's bytes and the Univer SDK's files and sheet blocks on it, and the move from one to the other. AT-14 passes on a directory and on SeaweedFS, in CI. The package also asks for one run on a cloud store. That run is ready, the workflow **Cloud store qualification** (`.github/workflows/storage-cloud.yml`), and needs what the repository does not hold: a bucket kept for tests and a key pair for it.

Asked whether to provide a bucket now or to treat the run as the two load figures were treated, the owner answered that it is planned for the second phase, and asked for one record of everything the second phase holds.

## Decision

1. **N1 is done without the cloud run.** What is tested, a directory and SeaweedFS, is what the project names for one's own machines ([decision 0019](0019-licenses.md)). The S3 code path is the same for a cloud store; what the run adds is the proof against one real provider.
2. **The cloud run belongs to the second phase.** It needs a test bucket and a key pair as the four repository secrets the workflow names, and one start by hand. Nothing in the code waits for it.
3. **One list.** The roadmap has a section, [The second phase](../roadmap.md#the-second-phase), that holds every item left to it: what it is, which package left it, where it stands, what it needs, and the decision that put it there. An item is added there by the decision that defers it and leaves the list when it is taken up as a package of its own or closed. Deferred items are not kept anywhere else as open work.

## Alternatives

- Keeping N1 open until a bucket exists. Not chosen: the package would wait on an account, not on work.
- Leaving deferred items where they were, in their packages' rows and plans. Not chosen: three packages already hold one each, and nobody reads three plans to learn what the second phase is.

## Consequences

- N1 is done; [#6](https://github.com/dream-num/open-workspace/issues/6) closes with this record.
- The two bullets decision 0064 placed under "Phase P1" move into the new section, unchanged in substance.
- A deployment that uses a cloud store before the run is made is on the code path SeaweedFS proves, and should run the workflow against its own provider first.
