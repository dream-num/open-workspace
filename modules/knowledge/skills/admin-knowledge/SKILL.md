---
name: admin-knowledge
description: Setting up Knowledge for an organization - which content is indexed (a whole source such as Drive or Chat, or one folder, shared drive or space), keeping index text on private model connections, and turning on search by meaning and answers from the workspace. For an administrator's agent; read it before changing content indexing or a knowledge setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Knowledge

Open Workspace {{version}}. Use this when an administrator wants the workspace's search and answers to find content, or to keep some of it out: a folder of sensitive files, a confidential space. The content index takes passages from Drive's names, Office documents' text and Chat's messages as they change, and every result is checked against the reader's access at that moment: indexing never shows anyone something they could not open. What is administered is what is indexed at all, and where its text may be sent for search by meaning. Admin › Apps › Knowledge holds both, with **Content indexing** on the same page.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.indexing.modules`: the installed content sources whose indexing the organization controls.
- `capability:admin.indexing.get` with a `module`, and a `place` for one folder, shared drive or space: whether it is indexed, whether a containing folder, drive or the whole source turned it off, and the version to change it against.
- `capability:admin.setting.list` with scope `organization`: `setting:knowledge.privateEmbeddings`, its value and version.
- `capability:models.feature.list`: the features `knowledge.index` (search by meaning) and `knowledge.answers` (answers from the workspace), whether each is on and with which model.

## Steps

1. **What is indexed.** `capability:admin.indexing.change` with the `module`, an optional `place` (`{ workspace, type, id }`: a folder or shared drive found with `capability:drive.admin.file.search`, a space with `capability:chat.admin.conversation.list`), `enabled`, the `expectedVersion` read and `expectedWorkspace`, the organization's id. Turning indexing off removes that place's indexed text and vectors at once; turning it on again indexes it anew as it changes. Ask before turning off any place or source, naming it, since its index is deleted at once.
2. **Where index text may go.** `setting:knowledge.privateEmbeddings` (on by default) sends index text and search queries only to model connections marked private, running on the company's own machines. Turned off, they may go to any connection the organization allows: say so, and ask first.
3. **Search by meaning and answers.** Each is an AI feature of the models module: turn it on with its model as the skill `admin-models` says, with `capability:models.feature.enable` and `knowledge.index` or `knowledge.answers`. Without them, search still finds words; with private embeddings on and no private connection, search by meaning has no model.

## Local keyword search

The deployment setting `setting:workspace.searchEngine` (`WORKSPACE_SEARCH_ENGINE`) defaults to `tantivy`. Use `database` to disable the local index and restart the server. Check `capability:knowledge.searchbackend.status` for the local state and pending resources. If a rebuild is needed, run `capability:knowledge.search.rebuild` and check the status again. Search remains available while the index catches up.

## Optional OpenSearch ranking

1. The deployment administrator sets `setting:knowledge.openSearchUrl`, `setting:knowledge.openSearchRegion` and any required `setting:knowledge.openSearchUser` and `setting:knowledge.openSearchCredential`. Use HTTPS outside loopback when sending credentials. Clear the previous credential before changing the endpoint. The username selects Basic authentication. A credential without a username uses Bearer authentication.
2. Run `capability:knowledge.searchbackend.test`. Report whether the cluster identified itself and accepted a synthetic write, search and cleanup. Never enter a real customer name or a secret in the test.
3. The organization can enable `setting:knowledge.openSearchEnabled`. Read `capability:knowledge.searchbackend.status` to check catch-up. If the cluster is offline, the database can still answer. A tenant verifies its own credentials and network placement.

## Outside the workspace

Nothing, unless a private model connection is to be added for embeddings: that is the skill `admin-models`, and its machine is the deployment's.

## Verify

- `capability:admin.indexing.get` for the source and the place: `enabled` and in effect, or off with the scope that turned it off.
- `capability:knowledge.search` as the administrator, for a word of a file they can read in an indexed place: it is found. Say that you searched as the administrator, whose access is not everyone's, and that indexing a large source takes time.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| A place stays off after turning it on | A containing folder, shared drive or the whole source is off: `capability:admin.indexing.get` says which |
| Search by meaning finds nothing new | The feature `knowledge.index` is off, has no model, or private embeddings are on and no connection is private |
| `conflict` | Someone changed it since it was read: read again |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Cited meeting decisions and actions

1. In Admin › Apps › AI models, test a chat connection, select a model for `knowledge.extract` and turn on **Decisions and commitments from meetings**.
2. Enable `setting:knowledge.expertise` if colleagues should be suggested from readable evidence. An employee can review and withdraw their own evidence through `capability:knowledge.expertise.mine` and `capability:knowledge.expertise.correct`; `capability:knowledge.expertise.search` answers at the requester's access. Read `setting:knowledge.extractChatTopics` before enabling model topic extraction. It also requires the space manager to enable topics in an internal Chat space. Read `setting:knowledge.privateExtraction`. Its default requires a private connection. If the organization chooses an external provider, explain that each request contains the selected minutes passages and apply the organization's decision about where those passages may go.
3. Enable `setting:knowledge.extractMeetings` in Admin › Apps › Knowledge or use `capability:admin.setting.change` with the current version. The worker indexes existing and edited minutes. Search for a decision in the ontology examples and open its cited point. Check it with an employee who already has access.
4. Turn `setting:knowledge.extractMeetings` off to withdraw observations. The separate indexing control for Minutes also removes its searchable passages.

## Text in uploaded scans

In Admin › Apps › Knowledge, set **OCR mode**, `setting:knowledge.ocrMode`. New organizations start with **Off**. An existing organization keeps its old remote choice from `setting:knowledge.ocrEnabled` until its first mode selection. After that, use the mode for all changes. Resetting it returns to the deployment default.

- **Remote** sends eligible uploads to a Document Intelligence Read API. A deployment administrator enters its origin in `setting:knowledge.ocrUrl`, its processing region in `setting:knowledge.ocrRegion` and the subscription key in `setting:knowledge.ocrCredential`. The credential stays in the masked Admin field. Clear the old credential before changing origins. Switching back to Remote reuses saved settings.
- **Local** uses the optional OCR service on each machine. Verify its loopback port in `setting:workspace.ocrPort` and processing region in `setting:workspace.ocrRegion`. Select Tiny, Small (default) or Medium in `setting:knowledge.ocrLocalTier`. The reference figures describe the upstream benchmark. Test a sample before relying on it. An unavailable local model never triggers a remote request.

A deployment administrator uses `capability:knowledge.ocr.test` or **Test OCR connection** to check the selected service within the organization's residency policy. Set `setting:knowledge.uploadTextMaxMiB` to the permitted file size. Its default is 16 MiB. Check a shared sample with selectable text and a scanned page as an employee who can open it. A protected file is searchable by name. Redacted PDF originals stay out of the recognition service. Turning recognition off withdraws its existing excerpts and preserves locally extracted text.

## Undo

### Organization mappings

Enable `setting:knowledge.suggestOntologyTypes` together with shared Chat topic extraction to offer repeated topics. `capability:knowledge.ontology.suggestions` includes only distinct current messages the editor can read. `capability:knowledge.ontology.propose` prepares an editable draft with an exact topic match. Verify its field mappings and preview it before choosing to publish.

Read the draft and its revision with `capability:knowledge.ontology.settings`, or inspect the grouped graph view of core, module, `org.`, draft, and recurring-topic suggestion nodes across sources and versions with `capability:knowledge.ontology.graph`. Draft edits use `capability:knowledge.ontology.change` with the expected workspace and revision. Compare the terms and an optional accessible example with `capability:knowledge.ontology.preview`. Publish the saved draft when its rule owner accepts it. A flow pins a numeric published version in `capability:knowledge.ontology.apply`. To roll back, preview that version and then restore it through the same change capability. Earlier published versions remain available to their existing flows.

### Bitemporal facts, conflicts and person erasure

Knowledge facts carry both valid time (`validFrom`/`validTo`) and record time (`recordedAt`/`supersededAt`). Use `capability:knowledge.fact.history` to inspect all bitemporal versions of a fact the caller can currently read, `capability:knowledge.conflict.list` to inspect open or resolved conflicts routed to entity type owners or knowledge administrators, and `capability:knowledge.conflict.resolve` to select the winning fact or record a reconciled value without overwriting history.

When an individual requests compliance erasure of their knowledge data, run `capability:knowledge.person.erase` (after confirming the person's identity and request): it physically deletes every bitemporal version of facts, relations, exclusions, and orphaned conflicts about or attributed to that person and writes a content-free audit entry.

- Indexing turned off is turned on again with the same capability; what was removed is indexed anew as it changes, not at once.
- `setting:knowledge.privateEmbeddings` changed with no `value` takes the default again. What was already sent to a connection cannot be called back: ask before turning it off.
