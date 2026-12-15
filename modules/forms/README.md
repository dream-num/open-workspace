# Forms

Surveys, questionnaires, data collection forms, and quizzes bound 1:1 to Univer Bases smart tables (`BP56`).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | BP56 |
| Requirements | Part C (C.1–C.5), Part F (Forms acceptance scenarios) |
| Depends on | `platform/core`, `platform/intl`, `platform/server-core`, `platform/client-core` |
| Today | `contracts/`, `server/`, `client/`, and migrations `630`–`634` in `platform/database`. |

## Owns

- Form definitions, sections, conditional branching rules, themes, quiz answer keys, publishing audiences, and post-submit settings (`forms_definitions`).
- Response index, anonymous internal keyed HMAC-SHA256 deduplication (`forms_dedup_keys`, `forms_responses`), manual quiz grades, and respondent own-response access.
- A definition change returns a published form to draft, preserving answers and stopping submissions until republished. Pausing collection alone retains published status.
- Public unauthenticated link tokens, trusted-proxy rate limits, and single-use local challenges (`forms_public_rate_limits`, `forms_public_challenges`).
- Header, section, question and choice pictures kept as rendered file parts. Signed-in and public displays check the current form, the audience and the referenced part before streaming the bytes.
- Form file-upload tracking (`forms_response_uploads`) and linked spreadsheet synchronization state (`forms_sheet_sync_state`).
- Visible Forms and Drive cards drawn in the browser from permission-checked batches of preview data. Explicit image requests still use the shared cover store.
- Built-in template gallery, AI drafting/suggestion/summarization uses (`forms.draft`, `forms.suggest`, `forms.summarize`), 23 capabilities, 9 declared events, and the GM3 Forms client UI.

## Offers to others

- Capabilities (`forms.form.*`, `forms.response.*`, `forms.quiz.*`, `forms.templates.list`, `forms.ai.*`, `forms.policy.get`) over HTTP, MCP, CLI, and Flows.
- Declared events (`forms.form.*`, `forms.response.*`, `forms.quiz.graded`) published via the outbox in each write transaction.
- Scoped smart-table record writes that trigger BP52 smart-table flow starters without granting respondents read access to the bound table.
