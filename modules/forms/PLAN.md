# Forms: implementation plan

1. Core & platform ports (`OFFICE_FORMS_PORT`, `MALWARE_SCANNER`, `FileLabelsPort.fileLabels`, `Documents.putUpload`, BP52 smart-table starter support in Automation, Copilot `copilot.agentSubmitForms` ask-list default & `MAX_TOOLS` priority).
2. Contracts (`modules/forms/contracts`) with all 19 question types, branching simulator, validation, quiz grading, prefilled links, templates, and 9 events.
3. Database schema (migrations `630`–`634`), SQLite and PostgreSQL repositories, schema snapshots, and migration/move tests.
4. Server module (`modules/forms/server`) with 23 capabilities, public routes, rate limits, local challenge, upload scanning, AI uses, notifications, and admin privilege/skill.
5. Client UI (`modules/forms/client`) in GM3 style with EN and `zh-CN` catalogs, a filterable gallery of 20 starters and replaceable header artwork (FRM-BP-003).
6. Dual-DB integration tests and Playwright E2E verification.
