# Selected Mail conversation with a private model

The desktop test opens a real Stalwart shared mailbox with read-only membership. A signed-in recipient approves the selected conversation read. Private Qwen must include the original cargo and the rescheduled pickup, while a separate email stays outside every model request. The fixture checks Sent and Drafts, an oversized conversation, and withdrawal of the reader's membership.

Use a production web build in `dist/`, the supported native Stalwart archive for the host, and the installed optional [private model service](../../../services/llm/README.md) with its Qwen2.5 0.5B Instruct model. Set `WORKSPACE_TEST_STALWART=1`, `WORKSPACE_TEST_STALWART_ARCHIVE` and `WORKSPACE_LLM_DIRECTORY` to the appropriate local values. The fixture creates a disposable workspace, mailbox, model credential and loopback services. The desktop checks took 28.1 seconds on SQLite and 30.7 seconds on PostgreSQL with the privately installed 0.5B model. It creates a separate database when `WORKSPACE_DATABASE=postgres` and `WORKSPACE_TEST_DATABASE_URL` identifies the test PostgreSQL service.

Run each database separately from the repository root:

```sh
WORKSPACE_DATABASE=sqlite pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-sqlite
WORKSPACE_DATABASE=postgres pnpm exec playwright test --config=tests/verification/mail/playwright.config.ts --output=test-results/mail-summary-postgres
```

Each run saves the rendered panel and its synthetic summary in the chosen output directory. The model observer records only whether known fixture phrases appeared.
