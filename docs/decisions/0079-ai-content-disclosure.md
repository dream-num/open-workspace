# 0079. Marking and disclosing AI-generated content

- **Date:** 2026-12-07
- **Status:** Accepted
- **Scope:** BP65 (Supplementary Requirement W.1 – W.6)

## Context

Organizations deploying Open Workspace across mainland China, the European Union / EEA, Japan, North America, and other regions face overlapping statutory and trust obligations for AI-generated synthetic content and AI-driven interactions:

- **Mainland China:** *Measures for Labeling AI-Generated Synthetic Content* (effective 2025-09-01) and mandatory national standard **GB 45438-2025** require both explicit visible labels and implicit machine-readable `AIGC` metadata (`Label`, `ContentProducer`, `ProduceID`, `ContentPropagator`, `PropagateID`), plus service-provider identification and disclosure on incoming AI-marked files.
- **European Union / EEA:** **EU AI Act Article 50** (applicable 2026-08-02) requires disclosing AI interactions to natural persons, embedding machine-readable provenance marks (such as C2PA Content Credentials) in synthetic audio, image, video, and text outputs, and labeling published synthetic media and public-interest text unless human editorial responsibility applies.
- **Japan, United States, Canada, and other jurisdictions:** While explicit statutory mandates differ or rely on sectoral/voluntary guidance, workspace trust still favors clear disclosure by default with administrator flexibility over visual style and placement.

At the same time, Open Workspace must uphold three core architectural constraints:

1. **Zero unapproved or native third-party dependencies** ([decision 0019](0019-licenses.md), [decision 0001](0001-stack.md)) — no native C/C++/Rust image toolchains, no GPL/AGPL libraries, and zero browser bundle bloat.
2. **Privacy by design** ([decision 0077](0077-learning-data-never-evaluates-individuals.md)) — disclosure metadata and provenance audit records must never embed individual `userId` values or personal names into files or audit tables.
3. **One authorization and policy model** ([decision 0076](0076-roles-approvals-forms-learning-data.md)) — administration uses a declared privilege (`models.disclosure.manage`) and integrates with the organization's existing data region (`modules/region`, G9).

## Decision

1. **Pure-TypeScript C2PA JUMBF, GB 45438-2025, IPTC/XMP codecs and PNG visible label compositor.**
   - `platform/core/src/ai-disclosure.ts` provides browser-safe jurisdiction policy resolution, privacy-safe payload builders, and pure-TypeScript binary encoders/inspectors for PNG (`caBX`, `tEXt`/`iTXt`), JPEG (`APP11`, `APP1`, `COM`), WebP (`C2PA`, `XMP `), WAV (`LIST`/`INFO`, `iXML`), MP3 (`ID3v2 TXXX`), MP4/M4A (`uuid`, `udta`), WebM/OGG, PDF (incremental `/Info` + XMP), and HTML (`<meta name="ai-generated-content">`, `<meta name="aigc">`, JSON-LD + optional banner).
   - `platform/server-core/src/ai-disclosure.ts` adds Node `zlib`-based PNG pixel compositing (`stampVisibleLabelOnPng`, rendering a crisp `"AI-generated"` corner pill badge directly into generated PNG pixels so the visible label survives Office PDF and PPTX export) and pure-TypeScript OOXML ZIP (`PPTX`/`DOCX`/`XLSX`) `docProps/custom.xml` + embedded `media/*` inspection and stamping.
   - Zero third-party dependencies are added.

2. **Jurisdiction legal floors driven by `modules/region` (G9).**
   - Organization region IDs/places resolve to `CN`, `EU`, `JP`, `US`, `CA`, or `OTHER`.
   - In `CN`, disabling explicit labels, implicit metadata, or AI interaction disclosures is refused with a `403 forbidden` error citing the 2025-09-01 Measures and GB 45438-2025; `serviceProviderCode` is surfaced as required.
   - In `EU`, disabling AI interaction disclosures, machine-readable implicit metadata, or published synthetic media/text explicit labels is refused with a `403 forbidden` error citing EU AI Act Article 50.
   - In `JP`, `US`, `CA`, and `OTHER`, disclosures default on for trust while administrators may freely customize styles, placements, custom labels, or toggles.

3. **Privacy-safe provenance and audit records (`models_ai_disclosure_records`, `models_ai_text_marks`).**
   - Migrations `675`–`676` add `models_ai_disclosure_policies`, `models_ai_disclosure_user_prefs`, `models_ai_disclosure_records`, and `models_ai_text_marks` with `ON DELETE CASCADE` on `workspaces(id)`.
   - Neither embedded C2PA/GB 45438 metadata nor `models_ai_disclosure_records` / `models_ai_text_marks` store `userId` or person names. Records store only `modelUse`, timestamps, detected/applied standards, `humanEdited`, `sourceOrigin`, and organization `serviceProviderCode`.

4. **End-to-end interaction, editor, export, and incoming-file coverage via `AI_DISCLOSURE_PORT`.**
   - **W.1 Interactions:** Meet voice agents self-announce as an AI assistant on their first speech turn in each call and carry an AI badge in the participant list; all 7 chat platform connectors (Feishu, Slack, DingTalk, WeCom, Discord, Teams, Google Chat) render native or prefixed AI badges on agent replies; Chat, Mail (`X-Open-Workspace-AI-Generated` + disclosure banner), Approvals, and Office comments surface explicit AI badges.
   - **W.2 / W.3 Generated content & export survival:** `models.draw` and `models.speak` automatically stamp generated bytes. Office `queuedConversions` post-processes completed PDF/PPTX/DOCX/XLSX exports to embed document-level C2PA + GB 45438 metadata while preserving visible pixel stamps on embedded images. AI-written editor text carries an active visual mark that clears once a person edits the document, while provenance history and exported files retain `humanEdited: true` (`c2pa.edited`).
   - **W.4 Incoming inspection & propagation:** Drive uploads, resumable uploads, internal uploads, Chat file cards, Mail attachments, and Sites assets are inspected for incoming C2PA, GB 45438, or IPTC/XMP provenance and display `"Contains AI-generated content"` (`包含 AI 生成内容`). Copying files (`drive.file.copy`) propagates disclosure records; published Sites carry `<meta>` and JSON-LD in the page and display the visible disclosure in the viewer footer; AI-generated Forms display a respondent disclosure banner.

5. **No mark removal and strict own-view preference boundary.**
   - Open Workspace exposes no capability, route, or UI button to strip C2PA or GB 45438 marks.
   - Personal preference `hideBadgesOwnView` (`models.disclosure.preferences.set`) applies solely to the caller's own screen and never hides labels on content shared with or addressed to other people.

## Consequences

- **Positive:** Deployments in China and the EU have enforceable legal floors out of the box without installing external native tools; every supported media and Office export format preserves machine-readable provenance across round-trips; individual privacy is protected in both file metadata and audit logs.
- **Trade-offs:** Pure-TypeScript C2PA JUMBF embeds a deterministic HMAC/SHA-256 integrity manifest rather than an X.509 CA-issued hardware timestamp signature; deployments requiring externally chained C2PA trust-list certificates should layer an external signing HSM or gateway in front of public distribution (documented in [docs/compliance/ai-disclosure.md](../compliance/ai-disclosure.md)).
