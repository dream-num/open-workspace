# Translation

Translate Office files when someone asks, and Chat messages for a reader who asks or who turned automatic translation on. The organization's translator, a model or a translation service, and its glossary apply.

[Design](DESIGN.md) · [Implementation plan](PLAN.md) · [Models](../../docs/design/models.md#8-translation)

| | |
| --- | --- |
| Work packages | A3, A5 |
| Requirements | AI-07, AI-09, CHAT-016, GLB-006, GLB-023 |
| Depends on | Models, Office, Drive and the task system |
| Today | The Office Tools dialog queues a translated copy in Drive. With M1 installed, Chat translates messages for their reader: by hand from a message's actions, and automatically for a reader who turned `translation.automatic` on, set at the deployment, the organization and the person (A5). Translations are kept per message revision, language and glossary version on SQLite and PostgreSQL, so the next reader of that language costs no call, and Chat hides both the action and the switch where no translator serves it. Both use the organization's model selection and optional glossary. Meet routes live caption text through this module with its own administrator-selected model use. The translation service's own Admin page, with dedicated services (A5.2, AI-09), is not built ([decision 0053](../../docs/decisions/0053-automatic-translation-and-dedicated-services.md)). |

The module owns the translation requests, the mapping between saved editor text and the provider's ordered results, and publication of the translated copy. Models owns provider selection, queues, credentials and usage. Drive owns the files and permission checks.


A document translation reads the latest saved Office revision and creates an independent Drive file. Copy permission on the source and create permission on the destination are checked again before publication. The task returns the new file. Retrying a completed publication returns that same file.

A message translation takes its conversation and one message ID, or up to 50 IDs as a page shows them, and a target language. The translation handler asks Chat for a message visible to the reader. It repeats that check when Models admits the request to its queue slot and after the provider replies. The response goes only to that reader. Editing or withdrawing the message invalidates the earlier translation. A translation is kept for the next reader of the same language and glossary version, and served only after that reader's own check; Chat's events for an edit, a removal or a deleted conversation remove it.
