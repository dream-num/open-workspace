# Translation

Translate Office files when someone asks, and Chat messages for a reader who asks or who turned automatic translation on. The organization's translator, a model or a translation service, and its glossary apply.

[Design](DESIGN.md) · [Implementation plan](PLAN.md) · [Models](../../docs/design/models.md#8-translation)

| | |
| --- | --- |
| Work packages | A3, A5 |
| Requirements | AI-07, AI-09, CHAT-016, GLB-006, GLB-023 |
| Depends on | Models, Office, Drive and the task system |
| Today | The Office Tools dialog queues a translated copy in Drive. With M1 installed, the Chat service translates a visible message on request. Both use the organization’s model selection and optional glossary. The [plan](PLAN.md) tracks AI-07 and the remaining Google measurements. Automatic translation beside that action, hiding both where no translator is configured, and the translation service's own Admin page are A5 ([decision 0053](../../docs/decisions/0053-automatic-translation-and-dedicated-services.md)); neither is built. |

The module owns the translation requests, the mapping between saved editor text and the provider's ordered results, and publication of the translated copy. Models owns provider selection, queues, credentials and usage. Drive owns the files and permission checks.


A document translation reads the latest saved Office revision and creates an independent Drive file. Copy permission on the source and create permission on the destination are checked again before publication. The task returns the new file. Retrying a completed publication returns that same file.

A message translation takes its conversation and message IDs and a target language. The translation handler asks Chat for a message visible to the reader. It repeats that check when Models admits the request to its queue slot and after the provider replies. The response goes only to that reader. Editing or withdrawing the message invalidates the earlier translation.
