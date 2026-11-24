# Knowledge

Search the organization's indexed passages. Every result identifies its source, the saved revision and a location inside that revision.

| | |
| --- | --- |
| Work package | KG1 ([#86](https://github.com/dream-num/open-workspace/issues/86)) |
| Depends on | W5 authorization, W7 events, W14 tasks and A1 models |
| Today | Three sources: Drive names, saved Office paragraphs, sheet cells and slide text, and Chat's messages, each found at its conversation and thread. The module queues changes and checks the source again when serving a result: a message is returned only to someone who reads it in Chat at that moment. KG1 is done by its scenarios; the [plan](PLAN.md) says what it leaves and to whom. |

Organization administrators can open **Admin › Apps › Knowledge** to switch indexing off for Drive, a folder or a shared drive, and for Chat or one of its spaces. They can also choose whether embeddings must use private connections. Turning a place back on schedules indexing of the current source revisions.

[Public contracts](../../platform/core/src/knowledge.ts) · [Design](DESIGN.md) · [Requirements](../../docs/requirements-knowledge.md)
