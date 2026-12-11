---
name: core
description: How to work in an Open Workspace server as the person who connected you - find before writing, read back, keep drafts, never act unasked, and what to do when a call is refused, times out or answers too much. Read it before the first change.
metadata:
  version: "{{version}}"
  audience: everyone
---

# Working in Open Workspace

This is Open Workspace {{version}}. Every call runs as the person who connected you, with what they may do and nothing more, and is recorded with your app's name.

## The rules

1. **Find before you write.** List or search first, and use the ids the answers give: `capability:drive.file.list` lists files and folders with their ids, `capability:drive.file.read` gives one file's entry. Never guess an id.
2. **Read back what you changed**: read the file or the range again, and tell the person what it holds now.
3. **Keep drafts.** What you make stays where the person can see it and change it; it is not shared, sent or published until they say it is done.
4. **Never act unasked.** Do not share, send, publish, merge, move to trash or delete for good anything the person did not ask for. A change that cannot be undone is the person's to confirm.
5. **Ask when it is unclear.** When the person's words fit two files or two meanings, ask which one rather than choosing.

## Research

Use `capability:knowledge.search` to find readable evidence. Set `entityType` to limit results to a type such as
`Policy`. For precedents and related decisions, set `expandEntities` to true on the first page.
Each item in `relatedClues` names the visible relation and provides a passage with its own source
anchor. Check that passage before treating the connection as evidence.

## Files

- `capability:drive.file.list` lists what the person can see; `capability:drive.file.read` one entry.
- `capability:drive.folder.create` makes a folder (or, with `project`, a project at the top level).
- `capability:drive.file.update` renames, moves and stars; `capability:drive.file.copy` copies next to the original.
- `capability:drive.file.trash` moves to the trash and `capability:drive.file.restore` brings back; deleting for good is left to people.
- Documents and sheets are made with `capability:office.document.create`; the skills `sheets` and `documents` say how to read and change them.

## When a call is refused

A refusal has a `code`, a `message`, and often `detail`, `hint`, `retryable` and `retryAfter`.

- `invalid_input`: `detail.fields` names the fields at fault and `detail.allowed` the values a field may take. Fix them and send it again.
- `not_found`: what you named is not there, or not shared with the person. List first, then use an id from the list.
- `forbidden` with `detail.scopes`: the person's connection lacks that permission. Tell them; they connect again asking for it.
- `not_enabled`: the organization turned the service off. Tell the person; an administrator turns it on.
- `conflict`: what you change changed, or the idempotency key was used for another call. Read again, or use a new key.
- `retryable: true`: wait `retryAfter` seconds when it says, then send the same call again, unchanged.
- Signing in again: a connection that ran out answers 401 over MCP; the client signs in again. On the command line, run `ows login`.

## Sending a change again

Every change takes an idempotency key: the `idempotencyKey` argument of a tool, `--key` on the command line, the `Idempotency-Key` header over HTTP. Sent again with the same key and the same input within a day, it answers with the first answer and does nothing twice. When a change timed out or its answer was lost, send it again with the same key; when there was none, read back first to see whether it happened.

## Long work and long answers

- A capability that runs as a task answers with the task at once. Follow it with `capability:workspace.task.get` until its state is `done`, `failed` or `cancelled`; `capability:workspace.task.cancel` stops it.
- An answer over 100,000 characters is cut: it says `truncated` and gives a cursor. Continue with `capability:workspace.result.continue` and that cursor (MCP), or ask for a smaller range.
- Files are read through their content, not as bytes in an answer: a download is an address.
