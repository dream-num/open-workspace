---
name: admin-forms
description: Configuring organization, department, and group governance policies for Open Workspace Forms - public publishing, anonymous internal forms, external file uploads, maximum upload size, response retention, public rate limits, and local challenge thresholds. For an administrator's agent; read it before changing any forms.* setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Forms governance and policy

Open Workspace {{version}}. Use this runbook when an administrator wants to allow or forbid public forms, control anonymous internal forms, govern file-upload limits and external uploads, set default response retention, or adjust public submission rate limits and local challenge thresholds. Policies compose through configuration layers (deployment, organization, department, and group) where stricter limits and locks always win.

## Rules

1. **Never ask for a secret, and never repeat one.** Forms policies contain no secrets; if an administrator shares a token or key anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Enabling public forms (`setting:forms.public.allowed`) or lowering retention (`setting:forms.retention.defaultDays`) changes external exposure or retention posture; explain the effect and wait for confirmation.
3. **Say what you could not verify.** Name any department or group layer you could not inspect.
4. **Read, then change.** Always inspect current effective settings and versions with `capability:admin.setting.list` or `capability:forms.policy.get` before calling `capability:admin.setting.change`.

## Check first

- `capability:forms.policy.get` reads the effective Forms policy for the caller's organization, department, and group layers.
- `capability:admin.setting.list` with scope `organization` (or `department` / `group`) lists each `forms.` setting, its effective value, its source layer, lock state, and version.

## Steps

Change any Forms policy setting with `capability:admin.setting.change` using the version read above (pass `departmentId` or `groupId` for lower scopes, and `lock` with a reason to prevent lower layers from overriding):

1. **Public publishing (anyone with the link)**: `setting:forms.public.allowed` (`false` by default, safety floor). Even when enabled, forms carrying a BP30 `noExternalSharing` sensitivity label or mandatory sign-in features (`file_upload`, `limitOneResponse`, `allowEditAfterSubmit`, `collectIdentity: "verified"`) still refuse unauthenticated access.
2. **Anonymous internal forms**: `setting:forms.anonymous.allowed` (`true` by default; may be disabled per organization, department, or group). When enabled, respondents sign in for one-response HMAC deduplication while response readers never see respondent identities.
3. **External file uploads**: `setting:forms.externalUploads.allowed` (`false` by default, safety floor). Controls whether guests may upload files into `file_upload` questions; unauthenticated visitors can never upload files.
4. **Maximum form upload size**: `setting:forms.upload.maxBytes` (default `10485760` bytes / 10 MB; narrows at lower layers).
5. **Default response retention**: `setting:forms.retention.defaultDays` (default `365` days; narrows at lower layers).
6. **Public abuse protection** (organization scope):
   - `setting:forms.public.rateLimitPerIpPerMinute` (default `10` submissions per IP per minute per form);
   - `setting:forms.public.rateLimitPerFormPerMinute` (default `120` submissions per minute per form);
   - `setting:forms.public.challengeAfter` (default `2` submissions per IP before requiring the built-in local challenge).

## Outside the workspace

Nothing is required outside the workspace. Public challenges are generated and verified locally with no external CAPTCHA service. If the deployment configures a malware scanner service, ensure it is reachable so uploaded form files are scanned before storage.

## Verify

- Call `capability:forms.policy.get` or `capability:admin.setting.list` again and confirm the new effective values, locks, and versions.
- If `setting:forms.public.allowed` was disabled, confirm public links refuse unauthenticated requests.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Refused: setting is locked or cannot be loosened | A higher layer (deployment or organization) set a stricter value or lock. Change it at that higher layer. |
| `conflict` on `capability:admin.setting.change` | Another administrator changed the setting since it was read. Read the latest version and retry. |
| `forbidden` on Forms settings | Caller lacks the `forms.policy.manage` privilege (or is outside their delegated department scope). |

## Undo

Revert any setting with `capability:admin.setting.change` using its previous value (or `value: null` to clear a department/group override and inherit from the parent layer).
