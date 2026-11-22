# T1 document tools acceptance and handoff

The scenarios specified before implementation cover collaborative Office tools and the creation of a downloadable file in Drive. They implement DOC-01, DOC-02, DOC-05 and AGF-001 through AGF-003. The method names and input schemas come from the shared capability registry. [Original scenarios](DESIGN.md#t1-acceptance-scenarios) · [Work package](https://github.com/dream-num/open-workspace/issues/12)

| Scenario | Evidence |
| --- | --- |
| A program creates and edits a presentation. Another reader sees the new slides and the latest text. | The HTTP and MCP tests check the returned slides. The browser opens the file, receives an edit while open, reopens the presentation and compares its text with the CLI result. |
| A program changes a smart table and a flow updates a record by its stable ID. | The service tests exercise fields, options, records and multiple tables. The browser opens the editor and reads back the flow’s change. |
| A program adds notes, shapes and connectors to a whiteboard, then edits and removes selected items. | The tests check labels, positions, connector endpoints and all-or-nothing mutation validation. A viewer can read the board and receives a refusal when trying to add an item. |
| A program exports an Office file to Drive. | The worker rechecks source and destination permissions. Tests download XLSX, CSV, TSV and PPTX, inspect slide XML and reopen exported presentations with the SDK. Revoking export rights or withholding permission on the destination prevents publication. |
| Edits and exports publish their declared events. | The tests match the actor, file, tool and revision. After a forced outbox failure and a restart the same request yields one edit or one export. The shared-storage test compares the committed object with its SQL key, size and SHA-256. |

[HTTP and MCP scenarios](../../apps/api/src/office-tools.test.ts) · [Editor, CLI and flow scenarios](../../tests/office-tools.spec.ts) · [Rollback and retry](../../apps/api/src/office-tool-recovery.test.ts) · [PowerPoint round trip](server/presentation-export.test.ts)

Run `pnpm verify` and the project’s PostgreSQL qualification. The dual-database API tests use `WORKSPACE_TEST_DATABASE_URL`. The browser suite selects PostgreSQL with `WORKSPACE_DATABASE=postgres` and `WORKSPACE_DATABASE_URL`. The recovery suite also exercises the deployment-selected store when configured with `WORKSPACE_STORAGE=s3` and its test bucket.

Translation (A3) can read and update document content through the same capability registry. Minutes (R7) can write through the collaborative document service and receive the declared change event. The export task runs through the exchange queue and returns the new Drive file ID. Workbook-to-PDF conversion remains part of the G6 work described in [decision 0038](../../docs/decisions/0038-outside-subscriptions.md).
