# Translation

Translate Office files and chat messages when someone requests it. The organization's model choice and glossary apply to that request.

[Design](DESIGN.md) · [Implementation plan](PLAN.md) · [Models](../../docs/design/models.md#8-translation)

| | |
| --- | --- |
| Work package | A3 |
| Requirements | AI-07, GLB-006, GLB-023 |
| Depends on | Models, Office, Drive and the task system |
| Today | The Office Tools dialog queues a translated copy in Drive. With M1 installed, the Chat service translates a visible message on request. Both use the organization’s model selection and optional glossary. The [plan](PLAN.md) tracks AI-07 and the remaining Google measurements. |

The module owns the translation requests, the mapping between saved editor text and the provider's ordered results, and publication of the translated copy. Models owns provider selection, queues, credentials and usage. Drive owns the files and permission checks.


A document translation reads the latest saved Office revision and creates an independent Drive file. Copy permission on the source and create permission on the destination are checked again before publication. The task returns the new file. Retrying a completed publication returns that same file.

A message translation takes its conversation and message IDs and a target language. The translation handler asks Chat for a message visible to the reader. It repeats that check when Models admits the request to its queue slot and after the provider replies. The response goes only to that reader. Editing or withdrawing the message invalidates the earlier translation.
