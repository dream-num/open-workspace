---
name: admin-interface
description: Choosing the organization's workspace interface pack (layout and visual skin) and default color palette, locking the palette if needed, and guiding personal appearance preferences. For an administrator's agent; read before changing workspace.interface settings.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Organization interface pack and appearance

Open Workspace {{version}}. Use this when an organization chooses which installed interface pack (layout and skin) everyone in the organization wears, sets or locks the default color palette, or inspects personal appearance settings. Everyone in the organization reads the active interface configuration with `capability:admin.interface.get`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Also ask before switching `setting:workspace.interface.pack`, because changing the layout pack switches every member's layout on their next reload.
3. **Say what you could not verify.** A check you could not run, a state you could not read, or visual rendering you could not inspect: name each in your answer.
4. **Never attempt to set the layout pack per person, department, or group.** `setting:workspace.interface.pack` is restricted to installation and organization scopes so teammates collaborate in one consistent layout.
5. **Read, then change.** Always inspect `capability:admin.interface.get` first to read the installed packs, each pack's palettes, and the current `expectedVersion` of each setting.
6. **This skill opens nothing.** If administration over MCP is off (`setting:workspace.mcpAdministration`), direct the administrator to **Admin › Account › Interface**.

## Check first

- `capability:admin.interface.get`: returns the organization's effective pack, default palette, lock state, `expectedVersion` values, and the deployment's `installed` interface packs.
- `capability:admin.appearance.get`: returns the caller's personal `setting:workspace.interface.theme` (`system`, `light`, `dark`), `setting:workspace.interface.palette`, and per-pack `setting:workspace.interface.layout` (pinned/hidden sidebar apps).

## Steps

1. **Change layout pack and/or default palette:** Call `capability:admin.interface.update` with `expectedWorkspace` and:
   - `pack`: `{ value, expectedVersion }` for `setting:workspace.interface.pack` (must match an installed pack id, or `null` to inherit the deployment default).
   - `palette`: `{ value, lock, expectedVersion }` for `setting:workspace.interface.palette` (must be one of the target pack's palettes; pass a non-empty `lock` string to prevent members from overriding it, or `null` to lift the lock).
2. **Personal appearance & layout:** Members can change their own `setting:workspace.interface.theme` (`system`, `light`, `dark`), unlocked `setting:workspace.interface.palette`, and per-pack `setting:workspace.interface.layout` (apps pinned to or unpinned from a pack's navigation rail) via `capability:admin.appearance.update`.

## Outside the workspace

Interface packs are selected from the packages installed in this deployment (`pnpm features`); nothing is configured on external services.

## Verify

- Call `capability:admin.interface.get` again and confirm `effective.pack`, `effective.palette`, and `effective.paletteLocked` match the intended state.
- Remind the administrator that open member tabs show a reload banner and switch layout on reload.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` naming installed packs | The requested pack is not installed in this deployment (`pnpm features`); pick one listed in `installed`. |
| `invalid_input` naming palettes | The palette id does not belong to the selected pack; pick one listed in that pack's `palettes`. |
| `forbidden` on `capability:admin.appearance.update` | The organization locked `setting:workspace.interface.palette`; lift the lock in `capability:admin.interface.update` if personal palette overrides should be allowed. |
| `conflict` | Another administrator updated interface settings since the last read; call `capability:admin.interface.get` and retry. |

## Undo

- Call `capability:admin.interface.update` with `value: null` and the current `expectedVersion` to return `setting:workspace.interface.pack` or `setting:workspace.interface.palette` to the inherited deployment default, or `lock: null` to unlock the palette.
