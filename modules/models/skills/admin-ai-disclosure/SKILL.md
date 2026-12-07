---
name: admin-ai-disclosure
description: Configuring AI-generated content labeling and disclosure policies by organization region (China Measures & GB 45438-2025, EU AI Act Article 50, Japan, North America, and global defaults), inspecting files for C2PA/GB 45438 provenance metadata, reviewing privacy-safe generation disclosure logs by model use, and managing personal own-view badge preferences. For administrators and their agents; read before changing Admin, Apps, AI disclosure.
metadata:
  version: "{{version}}"
  audience: administrators
---

# AI content disclosure & provenance

Open Workspace {{version}}. Use this runbook when an organization administrator reviews or updates how AI-generated synthetic content and AI interactions are disclosed across Drive, Office, Chat, Mail, Meet, Approvals, Sites, Forms, and connected external chat platforms.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type passwords, keys, tokens, or secrets into chat, and never repeat any secret that reaches the conversation.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Also summarize any organization-wide AI disclosure policy change and wait for confirmation before calling `capability:models.disclosure.policy.set`.
3. **Say what you could not verify.** Name any export check, third-party C2PA verification, or external legal review you could not run directly.
4. **Jurisdiction floors cannot be bypassed.** An organization's legal regime is derived automatically from its G9 data region (`capability:region.assignment.get`):
   - **Mainland China (`CN`)**: Explicit visible/spoken labels, implicit C2PA + GB 45438-2025 `AIGC` metadata, and AI interaction disclosures are legally mandatory under the *Measures for Labeling AI-Generated Synthetic Content* (effective 2025-09-01) and *GB 45438-2025*. Attempting to disable them is refused with `forbidden`. Configure a `serviceProviderCode` (`ContentProducer` / `ContentPropagator`).
   - **European Union / EEA (`EU`)**: AI interaction disclosures, machine-readable implicit provenance (C2PA), and explicit labels for published text and synthetic media are mandatory under *EU AI Act Article 50* (effective 2026-08-02). Attempting to disable them is refused with `forbidden`.
   - **Japan (`JP`), United States (`US`), Canada (`CA`), and other regions**: Defaults are ON for trust, and administrators may customize explicit label styles, placement, and optional settings freely.
5. **Never remove provenance marks.** Open Workspace provides no capability to strip C2PA, IPTC/XMP, or GB 45438-2025 metadata from files or exports.
6. **Privacy-safe provenance.** Disclosure metadata and audit logs record ONLY `modelUse`, timestamps, standards, and human-edit status — never `userId` or person names.

## Check first

- `capability:models.disclosure.policy.get`: inspect the organization's effective AI disclosure policy, resolved G9 region and legal regime, mandatory lock flags, explicit label styles per content kind (`media`, `audio`, `text`, `published`, `interaction`), allowed styles, and configured `serviceProviderCode`.
- `capability:models.disclosure.audit.list`: review privacy-safe AI content provenance and disclosure audit records filtered by `modelUse`, `contentKind`, `sourceOrigin`, `resourceType`, `resourceId`, `from`, or `to` (with aggregate counts by model use and content kind).
- `capability:models.disclosure.inspect`: inspect a Drive file (by `fileId`, subject to caller read access) or uploaded base64 bytes for C2PA Content Credentials, China GB 45438-2025 `AIGC`, IPTC/XMP provenance, and editor AI text marks.
- `capability:models.disclosure.preferences.get`: inspect the signed-in person's own-view badge preference (`hideBadgesOwnView`) and active org policy summary.

## Steps

1. **Review the active legal regime and locks**: call `capability:models.disclosure.policy.get`. Confirm whether `locks.explicitLocked`, `locks.implicitLocked`, `locks.interactionLocked`, `locks.publishedExplicitLocked`, or `locks.serviceProviderCodeRequired` apply.
2. **Update styles, placement, or service provider code**: call `capability:models.disclosure.policy.set` with `styles` (per content kind), `serviceProviderCode` (required for CN compliance), and optional boolean switches where not locked by jurisdiction. Always summarize what will change and wait for administrator confirmation before modifying organization-wide policy.
3. **Inspect incoming or exported files**: call `capability:models.disclosure.inspect` with `fileId` or `contentBase64` to verify C2PA and GB 45438-2025 provenance survives export (PDF, PPTX, DOCX, XLSX, PNG, JPEG, WebP, WAV, MP3, MP4, HTML) and is detected on incoming uploads.
4. **Review generation audit by model use**: call `capability:models.disclosure.audit.list` with optional `modelUse`, `contentKind`, or `sourceOrigin` filters to review disclosure coverage without tracking individuals.
5. **Adjust personal screen preference**: individuals may call `capability:models.disclosure.preferences.set` with `hideBadgesOwnView` to adjust badges in their own view only (never suppressing disclosure to others).

## Outside the workspace

- **Regulatory registration (Mainland China)**: Obtain the organization's official service provider / algorithm filing code (`ContentProducer` / `ContentPropagator`) from the relevant CAC filing portal before entering `serviceProviderCode`.
- **Legal review**: Confirm provider-versus-deployer obligations under the EU AI Act Article 50 and local regulations with the organization's legal counsel (`docs/compliance/ai-disclosure.md`).

## Verify

- Call `capability:models.disclosure.policy.get` after `capability:models.disclosure.policy.set` to confirm the saved styles, `serviceProviderCode`, and jurisdiction locks match expectations.
- For exported or uploaded files, call `capability:models.disclosure.inspect` to confirm `containsAiGenerated: true` and the expected `standards` (`c2pa`, `gb45438`, `iptc_xmp`).

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `forbidden` citing China Measures / GB 45438-2025 or EU AI Act Article 50 | The organization's G9 region legally requires that disclosure category; keep it enabled and adjust only permitted styles or `serviceProviderCode`. |
| `invalid_input` on `styles` | The chosen explicit style is not valid for that content kind; read `allowedStylesByKind` from `capability:models.disclosure.policy.get`. |
| `not_found` on `capability:models.disclosure.inspect` | The caller does not have read access to the specified Drive `fileId` or the file is in Trash. |

## Undo

- Call `capability:models.disclosure.policy.set` with the previous styles, `serviceProviderCode: null`, or previous boolean settings (within the organization's G9 legal floor).
- Call `capability:models.disclosure.preferences.set` with `hideBadgesOwnView: false` to restore default badges on the caller's own screen.
