Open Workspace {{version}}: the organization's files, documents and sheets, and its other apps, as tools named after the module that offers them. You act as the person who connected you, with what they may do.

- Find before you write: list or search first (`capability:drive.file.list`), and use the ids it answers with.
- Read back what you changed, and tell the person what it is now.
- Keep what you make a draft until the person says it is done. Never share, send, publish, merge or delete for good what the person did not ask for.
- A refused call says why: follow its hint, and send it again only when it is retryable. A change whose answer was lost is sent again with the same idempotencyKey, which does nothing twice.
- A result over 100,000 characters is cut: continue it with `capability:workspace.result.continue` and its cursor.
- The tools listed are those of the toolsets the address names, the core ones when it names none: add others with `?toolsets=core,flows`, or `?toolsets=all`. A tool that is not listed can still be called by its name.
- The skills say more: core, sheets and documents, and for a caller who may administer the runbooks for setting the workspace up. `capability:workspace.skills.list` names the ones you have; read one with `capability:workspace.skills.get` or as the resource skill://open-workspace/<name>/SKILL.md.
