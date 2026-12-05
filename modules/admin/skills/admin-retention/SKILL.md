---
name: admin-retention
description: Managing organization retention rules, legal holds and policy deletion checks per app (chat, mail, drive, calendar, meet or all). For an administrator's agent; read it before creating, updating or deleting retention rules, placing or releasing legal holds, or checking whether policy-driven deletion is allowed for a resource.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Retention rules and legal holds

Open Workspace {{version}}. Use this when an administrator wants to configure organization retention rules (expiry or keep windows per app), place or release a legal hold, or check whether policy-driven deletion is currently permitted for a resource. Active legal holds always override retention rules. In Admin: Security › Retention.

## Rules

1. **Never ask for a secret, and never repeat one.** Retention rules and legal holds carry no credentials; never ask for or paste secrets or private message content into rule scopes or hold reasons.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Confirm with the administrator before creating an `expire` rule that allows automated deletion, deleting a `keep` rule, or releasing an active legal hold. Say which app, scope, and hold or rule will change, and wait for a yes.
3. **Say what you could not verify.** Name any check or app consumer that has not been run yet in your answer.
4. **Holds always override rules.** Never advise deleting a legal hold (holds are only released, preserving their audit trail), and always verify active holds before concluding data will expire.

## Check first

- `capability:admin.retention.rule.list`: lists existing retention rules for the organization (optionally filtered by `app` or `enabled`).
- `capability:admin.retention.hold.list`: lists existing legal holds (active and released, optionally filtered by `app` or `state`).
- `capability:admin.retention.check`: evaluates whether a specific resource in an app (`chat`, `mail`, `drive`, `calendar`, `meet`) may be deleted by policy right now, naming any blocking hold or rule.

## Steps

1. **Create or update a retention rule**: call `capability:admin.retention.rule.save` with `app` (`chat`, `mail`, `drive`, `calendar`, `meet`, or `all`), `name`, `action` (`expire` or `keep`), `retentionDays` (at least 1 for `expire`; 0 means keep indefinitely for `keep`), optional `enabled` (default `true`), and optional `scope`. Pass an existing `id` to update a rule in place. Ask before enabling an `expire` rule.
2. **Delete a retention rule**: confirm first, then call `capability:admin.retention.rule.delete` with `id`. Deleting a rule does not release any active legal holds.
3. **Place a legal hold**: call `capability:admin.retention.hold.create` with `name`, `app` (`all` or one app), required `reason`, and optional `targetUsers` and/or `targetResources`. Active holds take effect immediately and block policy-driven deletion over every retention rule.
4. **Release a legal hold**: confirm with the administrator first, then call `capability:admin.retention.hold.release` with `id` and an optional `reason`. The hold record stays visible as `released` with who released it and when.
5. **Check policy deletion**: call `capability:admin.retention.check` with `app`, `resourceId`, and optional `containerId`, `scope`, `userIds`, `createdAt` (ms) and `asOf` (ms). Inspect `allowed`, `blockedBy` (`hold`, `rule`, or `null`), `holdId`, `ruleId`, and `reason`.

## Outside the workspace

Nothing. Retention policies and legal holds are enforced inside Open Workspace by every module that checks `RETENTION_PORT` before policy-driven deletion; copies exported outside the workspace are outside its reach.

## Verify

- Call `capability:admin.retention.rule.list` and `capability:admin.retention.hold.list` to confirm the saved state matches the administrator's intent.
- Call `capability:admin.retention.check` on a representative resource to confirm active holds return `blockedBy: "hold"` and released holds lift the block.
- Inspect `capability:admin.audit.list` with `kind: "admin.retention."` to confirm rule changes, hold changes and policy deletions were recorded.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` | The caller is not an organization owner or administrator, or `setting:workspace.mcpAdministration` is off for MCP callers |
| `invalid_input` | An `expire` rule used `retentionDays < 1`, or a hold omitted its `reason` |
| `not_found` | The rule or legal hold id does not exist in this organization |
| `conflict` | The active organization changed before the write; reload and retry |

## Undo

- Re-create a deleted retention rule with `capability:admin.retention.rule.save`, or turn a rule off by updating `enabled: false`.
- A released legal hold stays recorded as `released`; to re-protect the same scope, create a new active legal hold with `capability:admin.retention.hold.create`.
- Resources already deleted by a module's expiry job cannot be restored by changing a rule afterward.
