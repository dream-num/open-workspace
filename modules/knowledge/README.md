# Knowledge

Search the organization's indexed passages, and explore the graph of what its modules know for certain. Every result identifies its source, the saved revision and a location inside that revision, and is cut to what the caller may read at that moment.

| | |
| --- | --- |
| Work packages | KG1 ([#86](https://github.com/dream-num/open-workspace/issues/86)), KG2 ([#87](https://github.com/dream-num/open-workspace/issues/87)); KG3 ([#88](https://github.com/dream-num/open-workspace/issues/88)) includes organization mappings and meeting decisions and actions |
| Depends on | W5 authorization, W7 events, W14 tasks and A1 models |
| Today | **The content index** (KG1). Drive names, saved Office paragraphs, sheet cells and slide text, Chat messages and cited meeting minutes each retain their location in the source. The module queues changes and checks the source again when serving a result: a message is returned only to someone who reads it in Chat at that moment. **The graph and the ontology** (KG2). The core ontology is in [`platform/core`](../../platform/core/src/ontology.ts); a module adds types and relations and says which of its events state which facts in its manifest, checked when the server starts. Entities and relations are kept with the sources each relation was taken from, on both databases. `knowledge.ontology.describe`, `knowledge.entity.get`, `knowledge.entity.search` and `knowledge.entity.related` serve them on every channel, each relation only with a source the caller may read and two ends the caller may see; `knowledge.search` can be limited to an entity; `knowledge.answer` answers from the caller's passages through the models module's use `knowledge.answer` and names the passages it used. Chat states who wrote a message and in which conversation, Drive who made a file. The [plan](PLAN.md) says what each package leaves and to whom. |

The catalog grants source search separately from reading a passage or summary. Search and answer both require the spend act on the model use. Search can use embeddings to rank passages, and answer can send those passages to the answer model. Graph queries name the entity or ontology they read (AGP-024, AGP-025).

Organization administrators can open **Admin › Apps › Knowledge** to switch indexing off for Drive, a folder or a shared drive, and for Chat or one of its spaces. They can also choose whether embeddings must use private connections. Turning a place back on schedules indexing of the current source revisions.

[Public contracts](../../platform/core/src/knowledge.ts) · [Design](DESIGN.md) · [Requirements](../../docs/requirements-knowledge.md)

The Knowledge page in Admin lists the installed ontology's types, relations, source modules and feeding events. An administrator can search for examples and inspect a relation using their own knowledge access. Index management does not grant access to the underlying files or conversations.

**Meeting knowledge.** In Admin › Apps › AI models, test the connection, select a chat model for `knowledge.extract` and enable **Decisions and commitments from meetings**. In Admin › Apps › Knowledge, turn on **Extract decisions and actions from meeting minutes**. Extraction uses private connections by default. Existing and edited minutes are picked up by the worker. A decision or action links to its source revision and recording time. The organizer's edits supply the responsible person. An unassigned action has no person relation. Turning extraction off withdraws the observations. Owners can still review proposed tasks in Tasks.

**Organization mappings.** In Admin › Apps › Knowledge, define an `org.` type or relation from an installed source term and map its entity fields. Save the draft, preview its changes with a graph entity you can read, then publish. The preview lists visible flows to review when upgrading. A Flow calls `knowledge.ontology.apply` with the term, an entity reference and a numeric published version. Later edits and rollbacks preserve that version. Access to the underlying facts is checked at each invocation.
