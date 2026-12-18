# Office comparison

Projects obtains `Comparison` from the file kind's `revisions()` contribution. The input identifies a file, its kind and two native revisions. The optional left snapshot belongs to the authorized caller, for example a retained project attachment. The right revision is fixed when opened. The secretary passes fixed labels to lock a direct edit to the recorded before and after revisions. A different project target remounts both panes and cancels the previous read. A missing or mismatched snapshot must never be interpreted as a blank document.

The Office merge reviewer already has a materialized preview. It gives `Draft` the saved revision used by the merge guard and that preview. Both readers feed `SnapshotComparison`. Its renderers are local, read-only and disposed on close. Selecting an item cannot approve a draft or modify a file. The separate selective merge summary only lists edits that can be rejected individually.

Formula results in a draft can predate the agent edit or a reviewer exclusion. Draft comparisons ignore cached outputs on both sides and display expressions. Saved pairs still compare the stored results. The comparison never recalculates a historical workbook.

The review toolbar delegates to the same handlers as the original review. Historical comparisons never receive those handlers. The draft comparison and confirmation share a single proposed snapshot after exclusions, with no unfiltered history attached. Only unchanged sheet identities and cell values supported by the bounded snapshot writer can be reviewed selectively. A rebased draft can be reviewed as a whole. An edited confirmation checks the preview revision before editing the draft and the merge checks the revision again before publishing.

## Sources

- [Univer Workspace](https://github.com/dream-num/univer-workspace/tree/a4e6419def6e3b56a974db604505ac1f5322072b) provides the comparison engine integration and read-only factory patterns adapted in `engine.ts` and `runtime.ts`. The browser already has both authorized snapshots. It requests full results in pages of 1,000 items and uses the SDK's product contexts for sheet axes and paragraph alignment. Only contiguous changesets for the expected unit and interval supply history. Transformed merge previews, retained snapshots without available history and incomplete intervals use snapshot fidelity.
- [UniverKit](https://github.com/dream-num/univerkit/tree/0cd6e02ff4d9cc667f471330e69d8a0f42010117) provides the source of `@univerkit/unit-comparison-viewer` 1.0.0-rc.4 in `viewer/`. The package was unavailable from the public registry. The source and [Apache-2.0 license](viewer/LICENSE) stay together. Local adaptations use workspace icons, scoped utility styles, localized error and loading states, a formula-only filter, visible change counts and smart table option labels. Recheck those changes before replacing the source with a published package.

## Verification

Run [Office comparison](../../../../tests/office-comparison.spec.ts), [Projects](../../../../tests/projects.spec.ts) and the Copilot case in [agent review](../../../../tests/agent-review.spec.ts). Check both packs. A spreadsheet includes two FX strips, a searchable worksheet and workbook tree, synchronized selection and scrolling, and separate content and formatting projections. Docs and Smart Docs share the document adapter. Slides and boards render native canvases. Smart Tables align raw rows and fields across presentation modes. PDF has no Univer comparison adapter.
