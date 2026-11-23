# Translation

Translate Office files and chat messages when someone requests it. The organization's model choice and glossary apply to that request.

[Design](DESIGN.md) · [Implementation plan](PLAN.md) · [Models](../../docs/design/models.md#8-translation)

| | |
| --- | --- |
| Work package | A3 |
| Requirements | AI-07, GLB-006, GLB-023 |
| Depends on | Models, Office, Drive and the task system |
| Today | The server serves Office translation tasks and reader-only Chat translations through the organization’s chosen model. UI acceptance and external reference measurements are tracked in #34. |

The module owns the translation requests, the mapping between saved editor text and the provider's ordered results, and publication of the translated copy. Models owns provider selection, queues, credentials and usage. Drive owns the files and permission checks.
