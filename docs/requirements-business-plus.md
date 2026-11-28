# Google Workspace Business Plus parity

This supplement defines how a release measures its coverage of Google Workspace Business Plus. The product packages implement the individual features. BP0 establishes the baseline against which they report.

| Id | Priority | Requirement |
| --- | --- | --- |
| BPP-001 | P0 | Maintain one row per included feature in the [Business edition comparison](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions), supplemented by product help for features the comparison only names. Record the official source, the workspace part, the capability ids and the browser test that exercises the feature as available. Record any missing evidence. |
| BPP-002 | P0 | Record each row as `done`, `partial`, `missing`, or `out of scope`. Completion means every row is done or has an owner-approved exclusion with a reason and a decision link. Domain, tier, scale and entitlement restrictions belong with the feature. |
| BPP-003 | P0 | Run the parity evidence check in `pnpm check`. A completed row must identify registered capabilities and an actual end-to-end scenario. A stale or absent reference fails verification. |

The owner accepts AI parity by the outcome available with a company-selected model. Record vendor-specific differences with the feature and verify the user workflow. [Owner decision](https://github.com/dream-num/open-workspace/issues/525#issuecomment-7235518878)

## Acceptance

- **BPT-01** A maintainer can trace a feature from the Google source through its OWS implementation to a named browser test. Partial coverage describes the remaining behavior.
- **BPT-02** Removing or misspelling a completed feature's capability or browser scenario fails the check, including when its test file still exists.
- **BPT-03** A proposed exclusion remains outstanding until the owner records the reason and approval. The report distinguishes completion of the inventory from completion of the product.
