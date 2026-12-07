# AI-Generated Content Marking & Disclosure Compliance Guide

This guide describes how Open Workspace implements marking, provenance, and transparency disclosures for AI-generated synthetic content and AI interactions (BP65; Supplementary Requirement W.1 – W.6; [decision 0079](../decisions/0079-ai-content-disclosure.md)), how regional regulatory floors work, and which obligations remain with the deploying organization.

> [!IMPORTANT]
> This document is technical compliance documentation, not legal advice. Deploying organizations—especially those operating public-facing services, media publications, or regulated workflows in mainland China or the European Union—should review their exact provider vs. deployer obligations with qualified legal counsel.

## 1. Regional Regulatory Regimes

Open Workspace resolves each organization's regulatory regime from its configured data region (`modules/region`, G9). Administrators view the active regime and locks in **Admin › Apps › AI disclosure** (`/#/admin/p/models.disclosure`).

| Regime | Region Match Examples | Legal Basis | Explicit Labels | Implicit Metadata (C2PA + GB 45438) | AI Interaction Disclosure | Admin Customization |
| --- | --- | --- | --- | --- | --- | --- |
| `CN` | `cn-*`, mainland China places | *Measures for Labeling AI-Generated Synthetic Content* (2025-09-01) & **GB 45438-2025** | **Locked ON** | **Locked ON** | **Locked ON** | Styles/placement customizable; cannot disable; `serviceProviderCode` required |
| `EU` | `eu-*`, EEA member states | *EU AI Act* (Regulation (EU) 2024/1689) **Article 50** (2026-08-02) | **Locked ON** for published media/text | **Locked ON** | **Locked ON** | Styles/placement customizable; cannot disable mandatory Art. 50 controls |
| `JP` | `jp-*`, Japan | *AI Promotion Act* & METI/MIC transparency guidance | Default ON (unlocked) | Default ON (unlocked) | Default ON (unlocked) | Full customization of styles, placements, labels, and toggles |
| `US` / `CA` / `OTHER` | `us-*`, `ca-*`, `local-primary`, other | Voluntary / sectoral transparency frameworks (e.g., NIST AI RMF) | Default ON (unlocked) | Default ON (unlocked) | Default ON (unlocked) | Full customization of styles, placements, labels, and toggles |

Attempts to disable a legally locked setting via UI, HTTP API, or CLI (`models.disclosure.policy.set`) are refused with `403 forbidden` citing the applicable statute.

## 2. Supported Standards & Format Matrix

Every embedded implicit mark strictly omits personal identifiers (`userId` and person names are never written). Embedded payloads record only `modelUse`, UTC generation timestamp, `humanEdited` (`c2pa.created` vs. `c2pa.edited`), generator (`"Open Workspace"`), `contentKind`, opaque `ProduceID`/`PropagateID`, and organization `serviceProviderCode` (when configured).

| Format | Explicit Visible / Audible Mark | C2PA Content Credentials | China GB 45438-2025 (`AIGC`) | Incoming Inspection (W.4) |
| --- | --- | --- | --- | --- |
| **PNG** | Pure-TS composited `"AI-generated"` corner pill stamped into image pixels | `caBX` JUMBF box + `iTXt` XMP (`c2pa`, IPTC `trainedAlgorithmicMedia`) | `tEXt` chunk (`AIGC` JSON) | Yes (`caBX`, `tEXt`, `iTXt`) |
| **JPEG** | UI / export badge | `APP11` (`0xFFEB`) JUMBF + `APP1` XMP | `COM` (`AIGC` JSON) + XMP | Yes (`APP11`, `APP1`, `COM`) |
| **WebP** | UI / export badge | RIFF `C2PA` + `XMP ` chunks | `XMP ` (`AIGC` JSON) | Yes (`C2PA`, `XMP `) |
| **WAV** | Spoken prefix (TTS) / UI badge | `C2PA` + `iXML` chunks | `LIST`/`INFO` + `iXML` (`AIGC`) | Yes |
| **MP3** | Spoken prefix / UI badge | `ID3v2` `TXXX` (`C2PA`) | `ID3v2` `TXXX` (`AIGC`) | Yes |
| **MP4 / M4A** | UI badge | `uuid` box (C2PA BMFF UUID) | `udta` / `meta` (`AIGC`) | Yes |
| **WebM / OGG** | UI badge | Comment/tag metadata | `AIGC` comment tag | Yes |
| **PDF** | Embedded image pixel stamp survives PDF export | Incremental XMP stream + `/Info` `/C2PA` & `/DigitalSourceType` | `/Info` `/AIGC` + XMP | Yes |
| **PPTX / DOCX / XLSX** | Embedded image pixel stamp survives PPTX/DOCX export | `docProps/custom.xml` (`C2PA_Provenance`) + embedded `*/media/*` | `docProps/custom.xml` (`AIGC`) | Yes (both document properties and embedded media) |
| **HTML (Sites)** | Visible top disclosure banner (`data-open-workspace-ai-banner`) | `<script type="application/ld+json">` C2PA/IPTC block + `<meta name="ai-generated-content">` | `<meta name="aigc">` JSON | Yes |

## 3. Interaction & Application Disclosures

- **Meet voice agent (W.1):** On an AI agent's first speech turn in any call (`meet.agent.say`), Open Workspace prepends a localized spoken self-announcement (e.g., *"Hello, I am an AI assistant speaking on behalf of ..."*). Subsequent utterances in the same call omit the repeated prefix. The agent is continuously badged as AI in the meeting participant list.
- **Chat platforms (W.1):** Outbound agent replies across all 7 supported platforms (Feishu/Lark native `text_tag_list` card header, Slack Block Kit context badge + `[AI]` fallback, DingTalk, WeCom, Discord embed author `[AI]`, Microsoft Teams Adaptive Card disclosure run, and Google Chat `cardsV2` subtitle) carry explicit AI identification.
- **Chat, Mail, Approvals & Office comments (W.1):** Chat messages from personal/space/org agents display an explicit AI badge; AI-authored Mail adds `X-Open-Workspace-AI-Generated: true` and a visible disclosure header; Approvals tags secretary summaries, agent decisions, and AI comments; Office comments from apps/service accounts identify themselves clearly.
- **AI-written editor text (W.2):** AI-generated paragraphs in Docs/Slides/Sheets display an active `"AI-generated text"` indicator (`models_ai_text_marks`). When a human edits the document, the active indicator clears while provenance history and exported PDF/DOCX/PPTX files preserve `humanEdited: true` (`c2pa.edited`).
- **Incoming AI-marked files (W.4):** Files uploaded to Drive (direct PUT, resumable uploads, or internal imports), shared as Chat file cards, attached in Mail, or embedded in Sites are automatically inspected for C2PA, GB 45438-2025, and IPTC/XMP metadata and labeled `"Contains AI-generated content"` (`包含 AI 生成内容`). Copying a file (`drive.file.copy`) carries its provenance record onto the copy.
- **No mark removal & own-view boundary (W.5):** Open Workspace provides no feature to strip AI marks. Individual users may toggle `hideBadgesOwnView` (`models.disclosure.preferences.set`) to soften badges strictly on their own screen; content shared with or sent to others always retains organization disclosure labels and implicit provenance metadata.

## 4. Provider vs. Deployer Responsibilities

| Responsibility | Open Workspace (Platform) | Deploying Organization (Deployer / Service Provider) |
| --- | --- | --- |
| Explicit UI & image pixel badges | Built in and enforced by regional lock | Configure organization label styles and confirm visual adequacy for brand/sector |
| Implicit C2PA + GB 45438 metadata | Built in for generated and exported files | Set `serviceProviderCode` (`ContentProducer`/`ContentPropagator`) for China filings |
| X.509 CA-chained C2PA trust-list signing | Built-in HMAC/SHA-256 manifest digest; no bundled commercial CA private key | If publishing externally under strict C2PA Conformance Program trust lists, sign releases with an org-owned CA/HSM certificate |
| Upstream model provider compliance | Calls configured connections via `modules/models` | Ensure model provider agreements cover required AI Act Art. 50 / CAC algorithm filing obligations |
| Editorial exemption review (EU AI Act Art. 50(4)) | Tracks `humanEdited` transition automatically | Document human editorial responsibility policies when publishing AI-assisted public-interest text |
| Record retention & audit review | Privacy-safe `models.disclosure.audit.list` by `modelUse` (zero `userId`) | Review disclosure logs periodically and retain audit exports per local regulatory retention periods |
