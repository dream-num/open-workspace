# Projects implementation and acceptance

| Area | Acceptance evidence |
| --- | --- |
| Current project material thumbnails match the same version in Drive and Workbench | [File covers](../../tests/covers.spec.ts) |
| Linked space messages, posting, removal and keeping personal conversations out of previews | [Project chat](../../tests/projects.spec.ts) |
| Task state counts, overflow navigation, schedule scope selection and task follow-up | [Dashboard scenarios](../../tests/projects.spec.ts) |
| Creation, filtering, reopening, deletion, optional approval and prior project reference | [Browser scenarios](../../tests/projects.spec.ts) |
| Shared ownership, delegated scopes, revision binding, transfer and deletion | [HTTP and MCP tests](../../apps/api/src/projects.test.ts) and [service tests](server/project-service.test.ts) |
| Communication and restricted content | [Communication tests](server/communication.test.ts) |
| Office revisions, pictures and comparison | [Snapshot tests](../office/server/tools/version-snapshot.test.ts), [revision validation](../office/client/compare-revisions.test.ts) and [six product views](../../tests/office-comparison.spec.ts) |
| Schedule reconstruction | [Project timeline](client/schedule-history.test.ts), [month layout](client/project-month.test.ts) and [source permissions](../knowledge/server/source-history.test.ts) |
| Reports and citations | [Report tests](server/report-service.test.ts) |

## Release checks

- Keep one installable Projects client and server, one project store, one creation policy and no runtime redirects or aliases for the removed application.
- Preserve existing holds, grants and project identifiers on SQLite and PostgreSQL. Verify existing governance, policies, document links and approval references.
- Exercise the full optional integration matrix in an organization with mail, Chat, calendar, approvals and workflows. Test both a manager and a participant with restricted source access.
- Check both interface packs and the distinct Shared drives route. Verify a copied workflow with an expired recipient or a restricted file remains disabled until reviewed.
- Require a separate approved access process for restricted audit retrieval. Retention alone supplies no reading permission.
