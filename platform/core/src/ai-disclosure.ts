import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Marking and disclosing AI-generated synthetic content (BP65; Supplementary Requirement W.1 - W.6).
 *
 * Pure browser-and-server contracts, jurisdiction/region policy engine (China 2025-09-01 Measures &
 * GB 45438-2025, EU AI Act Article 50, Japan, North America, Other), privacy-safe provenance payload
 * builders (NEVER containing userId or person names), and pure-TypeScript binary encoders/parsers for
 * C2PA JUMBF, China GB 45438-2025 AIGC metadata, and IPTC/XMP across PNG, JPEG, WebP, WAV, MP3,
 * MP4/M4A, WebM/OGG, PDF, and HTML.
 *
 * Zero Node-only imports live here so browser clients and server modules share the exact same rules.
 * Node-dependent zlib operations (PNG visible-label pixel compositing and OOXML ZIP packaging) live
 * in `@open-workspace/server-core/ai-disclosure`.
 *
 * No mark-removal function is offered anywhere in Open Workspace.
 */

export const AI_DISCLOSURE_RESOURCE = "models.disclosure";
export const AI_DISCLOSURE_GENERATOR = "Open Workspace";
export const IPTC_TRAINED_ALGORITHMIC_MEDIA = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";

/** C2PA Manifest Store JUMBF UUID: 63327061-0011-0010-8000-00aa00389b71 ("c2pa"). */
export const C2PA_JUMBF_UUID = new Uint8Array([
  0x63, 0x32, 0x70, 0x61, 0x00, 0x11, 0x00, 0x10,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

/** ISO BMFF top-level UUID box identifier for embedded C2PA JUMBF stores (d8fec3d6-1b0e-483c-9297-5828877ec481). */
export const C2PA_BMFF_UUID = new Uint8Array([
  0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c,
  0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81,
]);

export const aiDisclosureRegimes = ["CN", "EU", "JP", "US", "CA", "OTHER"] as const;
export type AiDisclosureRegime = (typeof aiDisclosureRegimes)[number];

export const aiContentKinds = ["media", "audio", "text", "published", "interaction"] as const;
export type AiContentKind = (typeof aiContentKinds)[number];

export const aiExplicitStyles = ["badge", "corner", "caption", "banner", "spoken_prefix", "inline_chip"] as const;
export type AiExplicitStyle = (typeof aiExplicitStyles)[number];

export const aiExplicitPlacements = ["bottom-right", "bottom-left", "top-right", "top-left", "inline", "top-banner"] as const;
export type AiExplicitPlacement = (typeof aiExplicitPlacements)[number];

export const aiProvenanceStandards = ["c2pa", "gb45438", "iptc_xmp"] as const;
export type AiProvenanceStandard = (typeof aiProvenanceStandards)[number];

export const aiSourceOrigins = ["generated", "uploaded", "exported"] as const;
export type AiSourceOrigin = (typeof aiSourceOrigins)[number];

export const ALLOWED_STYLES_BY_KIND: Record<AiContentKind, readonly AiExplicitStyle[]> = {
  media: ["corner", "badge", "caption"],
  audio: ["spoken_prefix", "badge", "caption"],
  text: ["inline_chip", "badge", "banner"],
  published: ["banner", "badge", "caption"],
  interaction: ["badge", "inline_chip", "banner"],
};

export interface AiDisclosureStyleConfig {
  style: AiExplicitStyle;
  label?: string;
  placement?: AiExplicitPlacement;
}

export const DEFAULT_STYLES_BY_KIND: Record<AiContentKind, AiDisclosureStyleConfig> = {
  media: { style: "corner", placement: "bottom-right" },
  audio: { style: "spoken_prefix", placement: "inline" },
  text: { style: "inline_chip", placement: "inline" },
  published: { style: "banner", placement: "top-banner" },
  interaction: { style: "badge", placement: "inline" },
};

export interface JurisdictionLegalRules {
  regime: AiDisclosureRegime;
  regionId: string;
  regionPlace?: string;
  label: string;
  citation: string;
  effectiveDate?: string;
  explicitMandatory: boolean;
  implicitMandatory: boolean;
  interactionMandatory: boolean;
  publishedTextAndMediaExplicitMandatory: boolean;
  serviceProviderCodeRequired: boolean;
  mandatoryStandards: readonly AiProvenanceStandard[];
}

export interface AiDisclosurePolicy {
  workspace: string;
  explicitEnabled: boolean;
  implicitEnabled: boolean;
  interactionEnabled: boolean;
  styles: Record<AiContentKind, AiDisclosureStyleConfig>;
  serviceProviderCode?: string;
  updatedAt: number;
  updatedBy?: string;
}

export interface AiDisclosureLocks {
  explicitLocked: boolean;
  implicitLocked: boolean;
  interactionLocked: boolean;
  publishedExplicitLocked: boolean;
  serviceProviderCodeRequired: boolean;
}

export interface EffectiveAiDisclosurePolicy extends AiDisclosurePolicy {
  jurisdiction: JurisdictionLegalRules;
  locks: AiDisclosureLocks;
}

/**
 * Per-resource provenance & disclosure audit record.
 * Privacy rule (W.3): records ONLY `modelUse`, timestamps, standards, and edit state — NEVER `userId` or person name.
 */
export interface AiDisclosureRecord {
  id: string;
  workspace: string;
  resourceType: string;
  resourceId: string;
  contentKind: AiContentKind;
  modelUse: string;
  standards: AiProvenanceStandard[];
  humanEdited: boolean;
  sourceOrigin: AiSourceOrigin;
  explicitLabel?: string;
  serviceProviderCode?: string;
  details?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** Per-user UI preference for their own screen only; NEVER suppresses disclosure on content addressed to others. */
export interface AiDisclosureUserPreferences {
  workspace: string;
  userId: string;
  hideBadgesOwnView: boolean;
  updatedAt: number;
}

/** Compact summary hydrated onto Drive FileView, Chat file cards, Mail attachments, and Sites/Forms views. */
export interface FileAiDisclosureSummary {
  containsAiGenerated: boolean;
  standards: AiProvenanceStandard[];
  sourceOrigin?: AiSourceOrigin;
  contentKind?: AiContentKind;
  modelUse?: string;
  label?: string;
  humanEdited?: boolean;
  createdAt?: number;
  generatedAt?: string;
}

export const fileAiDisclosureSummarySchema: JsonSchema = {
  type: "object",
  required: ["containsAiGenerated", "standards"],
  properties: {
    containsAiGenerated: { type: "boolean", description: "Whether the file carries AI-generated provenance or was generated by an AI model." },
    standards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] }, description: "Detected or embedded provenance metadata standards (c2pa, gb45438, iptc_xmp)." },
    sourceOrigin: { type: "string", enum: [...aiSourceOrigins], description: "How the AI provenance entered the workspace: generated, uploaded, or exported." },
    contentKind: { type: "string", enum: [...aiContentKinds], description: "Content category of the AI-generated or detected material." },
    modelUse: { type: "string", description: "Workspace model use identifier that generated the content, never a person identifier." },
    label: { type: "string", description: "Explicit disclosure label applicable to the file." },
    humanEdited: { type: "boolean", description: "Whether a person subsequently edited the AI-generated content." },
    createdAt: { type: "integer", description: "Unix millisecond timestamp when provenance was recorded." },
    generatedAt: { type: "string", description: "ISO-8601 UTC timestamp when provenance was recorded." },
  },
};

/** Per-paragraph / per-block editor mark for AI-written text that clears visually on human edit while keeping history. */
export interface AiTextMark {
  id: string;
  fileId: string;
  blockKey: string;
  excerpt?: string;
  modelUse: string;
  generatedAt: string;
  humanEdited: boolean;
  humanEditedAt?: string;
  revision?: number;
}

/** China GB 45438-2025 implicit metadata JSON object (`AIGC`). */
export interface Gb45438AigcPayload {
  Label: "1";
  ContentProducer: string;
  ProduceID: string;
  ReservedCode1: string;
  ContentPropagator: string;
  PropagateID: string;
  ReservedCode2: string;
}

export interface C2paActionEntry {
  action: "c2pa.created" | "c2pa.edited";
  when: string;
  digitalSourceType: string;
  softwareAgent: string;
  parameters: {
    modelUse: string;
    contentKind: AiContentKind;
    humanEdited: boolean;
  };
}

export interface C2paManifestPayload {
  claim_generator: string;
  format: string;
  instance_id: string;
  assertions: [
    { label: "c2pa.actions"; data: { actions: C2paActionEntry[] } },
    { label: "stds.iptc.photo-metadata"; data: { "iptcExt:DigitalSourceType": string } },
    { label: "cn.gb45438.aigc"; data: Gb45438AigcPayload },
  ];
  signature_info: {
    alg: string;
    issuer: string;
    time: string;
    digest: string;
  };
}

/** Privacy-safe metadata input: contains ONLY model use, timestamps, edit state, content kind, and provider code. */
export interface AiProvenanceMetadataInput {
  modelUse: string;
  generatedAt: string;
  humanEdited?: boolean;
  contentKind?: AiContentKind;
  mediaType?: string;
  serviceProviderCode?: string;
  produceId?: string;
  propagateId?: string;
  signatureDigest?: string;
}

export interface AiProvenanceInspection {
  containsAiGenerated: boolean;
  standards: AiProvenanceStandard[];
  modelUse?: string;
  generatedAt?: string;
  humanEdited?: boolean;
  serviceProviderCode?: string;
  generator?: string;
  contentKind?: AiContentKind;
  produceId?: string;
  details: {
    c2pa?: Record<string, unknown>;
    gb45438?: Gb45438AigcPayload;
    iptcDigitalSourceType?: string;
    embeddedMediaCount?: number;
    sources?: string[];
  };
}

export const aiDisclosureEvents: readonly EventDefinition[] = [
  {
    type: "models.disclosure.policy.changed",
    version: 1,
    resource: AI_DISCLOSURE_RESOURCE,
    description: "An organization's AI-generated content disclosure policy or jurisdiction-enforced labeling styles were updated.",
    data: {
      type: "object",
      required: ["workspace", "regime", "explicitEnabled", "implicitEnabled", "interactionEnabled"],
      properties: {
        workspace: { type: "string", description: "Workspace identifier whose AI disclosure policy changed." },
        regime: { type: "string", enum: [...aiDisclosureRegimes], description: "Effective jurisdiction regime derived from the organization's region." },
        explicitEnabled: { type: "boolean", description: "Whether explicit visible or spoken AI disclosure labels are enabled." },
        implicitEnabled: { type: "boolean", description: "Whether machine-readable C2PA and GB 45438 implicit provenance metadata is enabled." },
        interactionEnabled: { type: "boolean", description: "Whether AI interaction disclosures across chat, mail, meetings, and chat platforms are enabled." },
      },
    },
  },
  {
    type: "models.disclosure.content.marked",
    version: 1,
    resource: AI_DISCLOSURE_RESOURCE,
    description: "AI-generated or exported content was stamped with explicit or implicit provenance metadata and recorded by model use.",
    data: {
      type: "object",
      required: ["recordId", "resourceType", "resourceId", "contentKind", "modelUse", "standards"],
      properties: {
        recordId: { type: "string", description: "Identifier of the provenance disclosure audit record." },
        resourceType: { type: "string", description: "Resource type carrying the disclosure mark." },
        resourceId: { type: "string", description: "Resource identifier carrying the disclosure mark." },
        contentKind: { type: "string", enum: [...aiContentKinds], description: "Kind of AI-generated content marked." },
        modelUse: { type: "string", description: "Model use identifier that produced the content." },
        standards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] }, description: "Implicit provenance metadata standards embedded." },
      },
    },
  },
  {
    type: "models.disclosure.content.inspected",
    version: 1,
    resource: AI_DISCLOSURE_RESOURCE,
    description: "An uploaded or received file was inspected for incoming C2PA, IPTC/XMP, or China GB 45438-2025 AI provenance metadata.",
    data: {
      type: "object",
      required: ["resourceType", "resourceId", "containsAiGenerated", "standards"],
      properties: {
        resourceType: { type: "string", description: "Resource type of the inspected file or attachment." },
        resourceId: { type: "string", description: "Resource identifier of the inspected file or attachment." },
        containsAiGenerated: { type: "boolean", description: "Whether incoming AI provenance metadata was detected." },
        standards: { type: "array", items: { type: "string", enum: [...aiProvenanceStandards] }, description: "Standards detected inside the file." },
      },
    },
  },
];

/* ---- Jurisdiction / Region Policy Engine (G9 integration) ---- */

const EU_EEA_CODES = new Set([
  "eu", "eea", "at", "be", "bg", "hr", "cy", "cz", "dk", "ee", "fi", "fr", "de",
  "gr", "hu", "ie", "it", "lv", "lt", "lu", "mt", "nl", "pl", "pt", "ro", "sk",
  "si", "es", "se", "is", "li", "no",
]);

const EU_EEA_PLACES = [
  "european union", "europe", "germany", "frankfurt", "berlin", "munich",
  "france", "paris", "ireland", "dublin", "netherlands", "amsterdam",
  "sweden", "stockholm", "spain", "madrid", "italy", "milan", "poland", "warsaw",
  "belgium", "brussels", "austria", "vienna", "finland", "helsinki",
  "denmark", "copenhagen", "portugal", "lisbon", "norway", "oslo", "iceland",
];

const CN_MAINLAND_EXCLUDED = /\b(hk|hong[\s-]?kong|tw|taiwan|mo|macau|macao)\b|香港|台湾|台灣|澳门|澳門/i;
const CN_MAINLAND_PLACES = /\b(china|prc|beijing|shanghai|shenzhen|guangzhou|hangzhou|chengdu|nanjing|suzhou|tianjin|wuhan|chongqing|mainland)\b|中国|北京|上海|深圳|广州|杭州|成都|南京|苏州/;
const JP_PLACES = /\b(japan|tokyo|osaka|kyoto|nagoya|fukuoka|sapporo)\b|日本|東京|大阪/;
const US_PLACES = /\b(united states|usa|u\.s\.|us-|virginia|oregon|california|texas|new york|ohio|iowa|seattle)\b/;
const CA_PLACES = /\b(canada|toronto|montreal|vancouver|ottawa|quebec|alberta)\b/;

/**
 * Maps an organization's G9 region id (and optional human-readable `place`) to its AI disclosure legal regime.
 */
export function resolveJurisdictionRegime(regionId: string | undefined, place?: string): AiDisclosureRegime {
  const id = (regionId ?? "").trim().toLowerCase();
  const loc = (place ?? "").trim().toLowerCase();
  const firstSegment = id.split(/[-_]/)[0] ?? "";

  if (!CN_MAINLAND_EXCLUDED.test(id) && !CN_MAINLAND_EXCLUDED.test(loc)) {
    if (firstSegment === "cn" || firstSegment === "china" || /^cn\b/.test(id) || CN_MAINLAND_PLACES.test(loc)) {
      return "CN";
    }
  }
  if (EU_EEA_CODES.has(firstSegment) || id.startsWith("eu-") || id.startsWith("eea-") || EU_EEA_PLACES.some((token) => loc.includes(token))) {
    return "EU";
  }
  if (firstSegment === "jp" || firstSegment === "japan" || id === "ap-northeast-1" || id === "ap-northeast-3" || JP_PLACES.test(loc)) {
    return "JP";
  }
  if (firstSegment === "us" || firstSegment === "usa" || US_PLACES.test(loc)) {
    return "US";
  }
  if (firstSegment === "ca" || firstSegment === "canada" || CA_PLACES.test(loc)) {
    return "CA";
  }
  return "OTHER";
}

export function legalRulesForRegime(regime: AiDisclosureRegime, regionId = "local-primary", regionPlace?: string): JurisdictionLegalRules {
  switch (regime) {
    case "CN":
      return {
        regime: "CN",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "China (CAC AI Labeling Measures & GB 45438-2025)",
        citation: "Measures for Labeling AI-Generated Synthetic Content (effective 2025-09-01) and GB 45438-2025",
        effectiveDate: "2025-09-01",
        explicitMandatory: true,
        implicitMandatory: true,
        interactionMandatory: true,
        publishedTextAndMediaExplicitMandatory: true,
        serviceProviderCodeRequired: true,
        mandatoryStandards: ["c2pa", "gb45438"],
      };
    case "EU":
      return {
        regime: "EU",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "European Union / EEA (EU AI Act Article 50)",
        citation: "EU AI Act (Regulation (EU) 2024/1689) Article 50 (effective 2026-08-02)",
        effectiveDate: "2026-08-02",
        explicitMandatory: false,
        implicitMandatory: true,
        interactionMandatory: true,
        publishedTextAndMediaExplicitMandatory: true,
        serviceProviderCodeRequired: false,
        mandatoryStandards: ["c2pa"],
      };
    case "JP":
      return {
        regime: "JP",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "Japan (AI Promotion Act & Voluntary Transparency Guidelines)",
        citation: "Japan AI Promotion Act & METI/MIC AI Guidelines for Business (voluntary explicit/implicit styling)",
        explicitMandatory: false,
        implicitMandatory: false,
        interactionMandatory: false,
        publishedTextAndMediaExplicitMandatory: false,
        serviceProviderCodeRequired: false,
        mandatoryStandards: [],
      };
    case "US":
      return {
        regime: "US",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "United States (Voluntary Provenance & Transparency Best Practices)",
        citation: "NIST AI 100-4 Synthetic Content Guidance & state disclosure practices",
        explicitMandatory: false,
        implicitMandatory: false,
        interactionMandatory: false,
        publishedTextAndMediaExplicitMandatory: false,
        serviceProviderCodeRequired: false,
        mandatoryStandards: [],
      };
    case "CA":
      return {
        regime: "CA",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "Canada (Voluntary AI Transparency Code)",
        citation: "Canada Voluntary Code of Conduct on the Responsible Development and Management of Advanced Generative AI Systems",
        explicitMandatory: false,
        implicitMandatory: false,
        interactionMandatory: false,
        publishedTextAndMediaExplicitMandatory: false,
        serviceProviderCodeRequired: false,
        mandatoryStandards: [],
      };
    default:
      return {
        regime: "OTHER",
        regionId,
        ...(regionPlace ? { regionPlace } : {}),
        label: "Default Global Trust Posture (C2PA & Voluntary Labels)",
        citation: "Open Workspace global trust defaults (explicit, implicit, and interaction disclosures enabled by default)",
        explicitMandatory: false,
        implicitMandatory: false,
        interactionMandatory: false,
        publishedTextAndMediaExplicitMandatory: false,
        serviceProviderCodeRequired: false,
        mandatoryStandards: [],
      };
  }
}

export function cloneDefaultStyles(): Record<AiContentKind, AiDisclosureStyleConfig> {
  return {
    media: { ...DEFAULT_STYLES_BY_KIND.media },
    audio: { ...DEFAULT_STYLES_BY_KIND.audio },
    text: { ...DEFAULT_STYLES_BY_KIND.text },
    published: { ...DEFAULT_STYLES_BY_KIND.published },
    interaction: { ...DEFAULT_STYLES_BY_KIND.interaction },
  };
}

export function defaultDisclosurePolicy(workspace: string): AiDisclosurePolicy {
  return {
    workspace,
    explicitEnabled: true,
    implicitEnabled: true,
    interactionEnabled: true,
    styles: cloneDefaultStyles(),
    updatedAt: 0,
  };
}

export function normalizeStyles(
  input: Partial<Record<AiContentKind, Partial<AiDisclosureStyleConfig>>> | undefined,
  base: Record<AiContentKind, AiDisclosureStyleConfig> = cloneDefaultStyles(),
): Record<AiContentKind, AiDisclosureStyleConfig> {
  const out = cloneDefaultStyles();
  for (const kind of aiContentKinds) {
    const prev = base[kind] ?? DEFAULT_STYLES_BY_KIND[kind];
    const patch = input?.[kind];
    const style = patch?.style ?? prev.style;
    const label = patch?.label !== undefined ? patch.label.trim().slice(0, 64) : prev.label;
    const placement = patch?.placement ?? prev.placement;
    out[kind] = {
      style,
      ...(label ? { label } : {}),
      ...(placement ? { placement } : {}),
    };
  }
  return out;
}

/**
 * Computes the effective policy for an organization by applying its G9 region's mandatory legal floor
 * over its stored preferences.
 */
export function effectiveDisclosurePolicy(
  stored: AiDisclosurePolicy,
  regionId: string,
  regionPlace?: string,
): EffectiveAiDisclosurePolicy {
  const regime = resolveJurisdictionRegime(regionId, regionPlace);
  const jurisdiction = legalRulesForRegime(regime, regionId, regionPlace);
  const locks: AiDisclosureLocks = {
    explicitLocked: jurisdiction.explicitMandatory,
    implicitLocked: jurisdiction.implicitMandatory,
    interactionLocked: jurisdiction.interactionMandatory,
    publishedExplicitLocked: jurisdiction.publishedTextAndMediaExplicitMandatory,
    serviceProviderCodeRequired: jurisdiction.serviceProviderCodeRequired,
  };
  return {
    ...stored,
    styles: normalizeStyles(stored.styles),
    explicitEnabled: (locks.explicitLocked || locks.publishedExplicitLocked) ? true : stored.explicitEnabled,
    implicitEnabled: locks.implicitLocked ? true : stored.implicitEnabled,
    interactionEnabled: locks.interactionLocked ? true : stored.interactionEnabled,
    jurisdiction,
    locks,
  };
}

/**
 * Validates an administrator's requested disclosure policy change against the organization's G9 jurisdiction.
 * Refuses any attempt to disable legally mandatory disclosures in China (CN) or EU/EEA (EU).
 */
export function validateDisclosurePolicyUpdate(
  patch: {
    explicitEnabled?: boolean;
    implicitEnabled?: boolean;
    interactionEnabled?: boolean;
    styles?: Partial<Record<AiContentKind, Partial<AiDisclosureStyleConfig>>>;
    serviceProviderCode?: string | null;
  },
  regionId: string,
  regionPlace?: string,
): { ok: true } | { ok: false; code: "forbidden" | "invalid_input"; reason: string; citation?: string } {
  const regime = resolveJurisdictionRegime(regionId, regionPlace);
  const rules = legalRulesForRegime(regime, regionId, regionPlace);

  if (patch.explicitEnabled === false && rules.explicitMandatory) {
    return {
      ok: false,
      code: "forbidden",
      reason: `Organizations in ${rules.label} cannot disable explicit AI-generated content labels under ${rules.citation}.`,
      citation: rules.citation,
    };
  }
  if (patch.explicitEnabled === false && rules.publishedTextAndMediaExplicitMandatory) {
    return {
      ok: false,
      code: "forbidden",
      reason: `Organizations in ${rules.label} cannot disable explicit labels for published AI-generated text and synthetic media under ${rules.citation}.`,
      citation: rules.citation,
    };
  }
  if (patch.implicitEnabled === false && rules.implicitMandatory) {
    return {
      ok: false,
      code: "forbidden",
      reason: `Organizations in ${rules.label} cannot disable machine-readable implicit AI provenance metadata (C2PA / GB 45438-2025) under ${rules.citation}.`,
      citation: rules.citation,
    };
  }
  if (patch.interactionEnabled === false && rules.interactionMandatory) {
    return {
      ok: false,
      code: "forbidden",
      reason: `Organizations in ${rules.label} cannot disable AI interaction disclosure under ${rules.citation}.`,
      citation: rules.citation,
    };
  }

  if (patch.styles) {
    for (const [rawKind, cfg] of Object.entries(patch.styles)) {
      if (!(aiContentKinds as readonly string[]).includes(rawKind)) {
        return { ok: false, code: "invalid_input", reason: `Unknown AI disclosure content kind "${rawKind}".` };
      }
      const kind = rawKind as AiContentKind;
      if (cfg?.style !== undefined && !ALLOWED_STYLES_BY_KIND[kind].includes(cfg.style)) {
        return {
          ok: false,
          code: "invalid_input",
          reason: `Style "${cfg.style}" is not allowed for "${kind}". Allowed styles: ${ALLOWED_STYLES_BY_KIND[kind].join(", ")}.`,
        };
      }
      if (cfg?.placement !== undefined && !(aiExplicitPlacements as readonly string[]).includes(cfg.placement)) {
        return { ok: false, code: "invalid_input", reason: `Unknown placement "${cfg.placement}".` };
      }
      if (cfg?.label !== undefined && cfg.label.trim().length > 64) {
        return { ok: false, code: "invalid_input", reason: "Custom explicit disclosure labels are at most 64 characters." };
      }
    }
  }

  if (typeof patch.serviceProviderCode === "string" && patch.serviceProviderCode.trim().length > 128) {
    return { ok: false, code: "invalid_input", reason: "Service provider code is at most 128 characters." };
  }

  return { ok: true };
}

/* ---- Localized Default Labels & Disclosure Formatters ---- */

export function isChineseLocale(locale?: string): boolean {
  return Boolean(locale && /^zh\b/i.test(locale.trim()));
}

export function defaultExplicitLabel(locale?: string): string {
  return isChineseLocale(locale) ? "AI 生成" : "AI-generated";
}

export function containsAiLabel(locale?: string): string {
  return isChineseLocale(locale) ? "包含 AI 生成内容" : "Contains AI-generated content";
}

/**
 * Boolean predicate checking whether a message or comment body already carries an explicit AI
 * disclosure tag or leading disclosure prefix (`data-ai-disclosure="true"`, `[AI-generated...]`,
 * `[AI 生成...]`, `[AI]`, `[AI · Name]`, or `[... — Sent by AI assistant]`).
 */
export function hasExplicitAiDisclosureText(text?: string | null): boolean {
  if (!text) return false;
  if (/data-ai-disclosure=["']true["']/i.test(text)) return true;
  const trimmed = text.trimStart();
  return /^\[(?:AI-generated|AI\s*生成|AI(?:\b|[\s·—\-:\]])|[^\]]{1,64}\s+—\s+Sent by AI assistant\])/i.test(trimmed);
}

export function defaultAiBadgeLabel(locale?: string): string {
  return isChineseLocale(locale) ? "AI 助手" : "AI";
}

/**
 * Formats the mandatory first-utterance self-announcement for a meeting voice agent (W.1).
 */
export function formatMeetingAnnouncement(agentName: string | undefined, locale?: string): string {
  const cleanName = (agentName ?? "").trim();
  if (isChineseLocale(locale)) {
    return cleanName
      ? `你好，我是本次会议的 AI 助手 ${cleanName}。`
      : "你好，我是本次会议的 AI 助手。";
  }
  return cleanName
    ? `Hello, I am ${cleanName}, an AI assistant in this meeting.`
    : "Hello, I am an AI assistant in this meeting.";
}

/**
 * Ensures an outbound secretary/bot reply on an external chat platform carries a clear AI disclosure badge.
 */
export function formatChatPlatformDisclosure(
  text: string,
  options: { label?: string; agentName?: string; locale?: string } = {},
): string {
  const zh = isChineseLocale(options.locale);
  const customLabel = options.label?.trim();
  const agentName = options.agentName?.trim();
  let badge: string;
  if (customLabel && agentName) {
    badge = customLabel.toLowerCase().includes(agentName.toLowerCase())
      ? customLabel
      : `${customLabel} · ${agentName}`;
  } else if (customLabel) {
    badge = customLabel;
  } else if (agentName) {
    badge = zh ? `AI 秘书 · ${agentName}` : `AI · ${agentName}`;
  } else {
    badge = zh ? "AI 助手" : "AI";
  }
  const prefix = `[${badge}]`;
  const trimmed = text.trimStart();
  if (trimmed.startsWith(prefix) || /^\[AI\b/i.test(trimmed) || trimmed.startsWith("[AI ")) {
    return text;
  }
  return `${prefix} ${text}`;
}

/* ---- Privacy-Safe Provenance Payload Builders (W.3) ---- */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

function sanitizeModelUse(modelUse: string): string {
  const clean = (modelUse || "workspace.ai").replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 120);
  return clean || "workspace.ai";
}

function sanitizeIso(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString();
}

function deterministicHex(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

function opaqueId(prefix: string, input: AiProvenanceMetadataInput): string {
  const base = `${prefix}:${sanitizeModelUse(input.modelUse)}:${sanitizeIso(input.generatedAt)}:${input.contentKind ?? "media"}`;
  const hex = deterministicHex(base) + deterministicHex(`${base}:2`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Builds the China GB 45438-2025 `AIGC` implicit metadata JSON object.
 * Privacy invariant: NEVER accepts or writes user IDs or person names.
 */
export function buildGb45438Payload(input: AiProvenanceMetadataInput): Gb45438AigcPayload {
  const producer = (input.serviceProviderCode?.trim() || AI_DISCLOSURE_GENERATOR).slice(0, 128);
  const produceId = (input.produceId?.trim() || opaqueId("produce", input)).slice(0, 128);
  const propagateId = (input.propagateId?.trim() || opaqueId("propagate", input)).slice(0, 128);
  return {
    Label: "1",
    ContentProducer: producer,
    ProduceID: produceId,
    ReservedCode1: sanitizeModelUse(input.modelUse),
    ContentPropagator: producer,
    PropagateID: propagateId,
    ReservedCode2: input.humanEdited ? "edited" : "generated",
  };
}

/**
 * Builds the C2PA Content Credentials manifest payload including `c2pa.actions`,
 * IPTC `trainedAlgorithmicMedia`, and GB 45438-2025 assertion.
 */
export function buildC2paManifestPayload(input: AiProvenanceMetadataInput): C2paManifestPayload {
  const modelUse = sanitizeModelUse(input.modelUse);
  const generatedAt = sanitizeIso(input.generatedAt);
  const humanEdited = Boolean(input.humanEdited);
  const contentKind: AiContentKind = input.contentKind ?? "media";
  const gb45438 = buildGb45438Payload(input);
  const digest = input.signatureDigest?.trim() || `sha256:${deterministicHex(`${modelUse}|${generatedAt}|${gb45438.ProduceID}|${humanEdited}`)}`;
  return {
    claim_generator: AI_DISCLOSURE_GENERATOR,
    format: input.mediaType || "application/octet-stream",
    instance_id: `urn:uuid:${gb45438.ProduceID}`,
    assertions: [
      {
        label: "c2pa.actions",
        data: {
          actions: [{
            action: humanEdited ? "c2pa.edited" : "c2pa.created",
            when: generatedAt,
            digitalSourceType: IPTC_TRAINED_ALGORITHMIC_MEDIA,
            softwareAgent: AI_DISCLOSURE_GENERATOR,
            parameters: { modelUse, contentKind, humanEdited },
          }],
        },
      },
      {
        label: "stds.iptc.photo-metadata",
        data: {
          "iptcExt:DigitalSourceType": IPTC_TRAINED_ALGORITHMIC_MEDIA,
        },
      },
      {
        label: "cn.gb45438.aigc",
        data: gb45438,
      },
    ],
    signature_info: {
      alg: "HS256",
      issuer: gb45438.ContentProducer,
      time: generatedAt,
      digest,
    },
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Builds an XMP metadata packet containing IPTC `DigitalSourceType`, `c2pa:manifest`, and GB 45438 `AIGC`.
 */
export function buildIptcXmpPacket(input: AiProvenanceMetadataInput): string {
  const manifest = buildC2paManifestPayload(input);
  const gb = manifest.assertions[2].data;
  const generatedAt = sanitizeIso(input.generatedAt);
  const manifestJson = escapeXml(JSON.stringify(manifest));
  const gbJson = escapeXml(JSON.stringify(gb));
  return [
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>`,
    `<x:xmpmeta xmlns:x="adobe:ns:meta/">`,
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">`,
    `<rdf:Description rdf:about=""`,
    ` xmlns:xmp="http://ns.adobe.com/xap/1.0/"`,
    ` xmlns:iptcExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"`,
    ` xmlns:c2pa="http://c2pa.org/ns/1.0/"`,
    ` xmlns:aigc="http://open-workspace.dev/ns/gb45438/2025/"`,
    ` xmp:CreatorTool="${AI_DISCLOSURE_GENERATOR}"`,
    ` xmp:CreateDate="${generatedAt}"`,
    ` iptcExt:DigitalSourceType="${IPTC_TRAINED_ALGORITHMIC_MEDIA}"`,
    ` c2pa:manifest="${manifestJson}"`,
    ` aigc:AIGC="${gbJson}"/>`,
    `</rdf:RDF>`,
    `</x:xmpmeta>`,
    `<?xpacket end="w"?>`,
  ].join("");
}

/* ---- Binary Helpers & CRC-32 ---- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function u32le(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]);
}

function u16be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function readU32be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readU32le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function readU16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length && offset + i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function bytesEqual(a: Uint8Array, aOffset: number, b: Uint8Array): boolean {
  if (aOffset + b.byteLength > a.byteLength) return false;
  for (let i = 0; i < b.byteLength; i++) {
    if (a[aOffset + i] !== b[i]) return false;
  }
  return true;
}

/* ---- C2PA JUMBF Superbox Encoder & Parser ---- */

/**
 * Encodes a valid ISO/IEC 19566-5 JUMBF superbox (`jumb` -> `jumd` with C2PA UUID + `c2ma` manifest JSON).
 */
export function buildC2paJumbfBox(input: AiProvenanceMetadataInput): Uint8Array {
  const manifest = buildC2paManifestPayload(input);
  const labelBytes = ascii("c2pa\0");
  // jumd payload: 16-byte UUID + 1-byte toggles (0x03 = requestable + label present) + label\0
  const jumdPayload = concatBytes(C2PA_JUMBF_UUID, new Uint8Array([0x03]), labelBytes);
  const jumdBox = concatBytes(u32be(8 + jumdPayload.byteLength), ascii("jumd"), jumdPayload);

  const manifestBytes = encoder.encode(JSON.stringify(manifest));
  const c2maBox = concatBytes(u32be(8 + manifestBytes.byteLength), ascii("c2ma"), manifestBytes);

  const superPayload = concatBytes(jumdBox, c2maBox);
  return concatBytes(u32be(8 + superPayload.byteLength), ascii("jumb"), superPayload);
}

const MAX_JUMBF_MATCHES = 64;
const MAX_JUMBF_SUBBOXES = 256;
const MAX_C2PA_MANIFEST_JSON_BYTES = 1_048_576;

function findBytesIndex(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  const limit = haystack.byteLength - needle.byteLength;
  const first = needle[0];
  for (let i = from; i <= limit; i++) {
    if (haystack[i] === first && bytesEqual(haystack, i, needle)) return i;
  }
  return -1;
}

function parseJumbAt(
  bytes: Uint8Array,
  pos: number,
  budget: { subboxes: number },
): { manifest?: Record<string, unknown>; validC2pa: boolean } | undefined {
  if (pos < 0 || pos + 16 > bytes.byteLength) return undefined;
  if (bytes[pos + 4] !== 0x6a || bytes[pos + 5] !== 0x75 || bytes[pos + 6] !== 0x6d || bytes[pos + 7] !== 0x62) {
    return undefined;
  }
  const totalLen = readU32be(bytes, pos);
  if (totalLen < 16 || pos + totalLen > bytes.byteLength) return undefined;
  const end = pos + totalLen;
  let cursor = pos + 8;
  let sawC2paUuid = false;
  let manifest: Record<string, unknown> | undefined;
  while (cursor + 8 <= end && budget.subboxes < MAX_JUMBF_SUBBOXES) {
    budget.subboxes++;
    const boxLen = readU32be(bytes, cursor);
    if (boxLen < 8 || cursor + boxLen > end) break;
    const boxType = asciiAt(bytes, cursor + 4, 4);
    const payloadStart = cursor + 8;
    const payloadEnd = cursor + boxLen;
    if (boxType === "jumd" && payloadStart + 16 <= payloadEnd) {
      if (bytesEqual(bytes, payloadStart, C2PA_JUMBF_UUID)) {
        sawC2paUuid = true;
      }
    } else if ((boxType === "c2ma" || boxType === "json") && payloadEnd > payloadStart && payloadEnd - payloadStart <= MAX_C2PA_MANIFEST_JSON_BYTES) {
      try {
        const parsed = JSON.parse(decoder.decode(bytes.subarray(payloadStart, payloadEnd)));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          manifest = parsed as Record<string, unknown>;
        }
      } catch {
        // Real third-party C2PA JUMBF stores use CBOR inside c2ma; mark as valid C2PA via UUID.
      }
    }
    cursor += boxLen;
  }
  return sawC2paUuid ? { validC2pa: true, manifest } : undefined;
}

/**
 * Parses a C2PA JUMBF superbox (`jumb` carrying `jumd` C2PA UUID and `c2ma` manifest content).
 * Scans linearly for the 16-byte C2PA UUID first so inputs without C2PA fail fast in O(N).
 */
export function parseC2paJumbfBox(bytes: Uint8Array): { manifest?: Record<string, unknown>; validC2pa: boolean } {
  if (bytes.byteLength < 16) return { validC2pa: false };
  const uuidPos = findBytesIndex(bytes, C2PA_JUMBF_UUID, 0);
  if (uuidPos < 0) return { validC2pa: false };

  const budget = { subboxes: 0 };
  // Fast path: in standard C2PA JUMBF, `jumd` starts immediately at `jumb + 8` and the UUID at `jumb + 16`.
  if (uuidPos >= 16) {
    const direct = parseJumbAt(bytes, uuidPos - 16, budget);
    if (direct) return direct;
  }

  let jumbMatches = 0;
  for (let pos = 0; pos + 16 <= bytes.byteLength && jumbMatches < MAX_JUMBF_MATCHES && budget.subboxes < MAX_JUMBF_SUBBOXES; pos++) {
    if (bytes[pos + 4] !== 0x6a || bytes[pos + 5] !== 0x75 || bytes[pos + 6] !== 0x6d || bytes[pos + 7] !== 0x62) continue;
    jumbMatches++;
    const found = parseJumbAt(bytes, pos, budget);
    if (found) return found;
  }

  // Raw C2PA UUID was verified above (covers third-party C2PA tools encoding CBOR manifests).
  return { validC2pa: true };
}

/* ---- Inspection Accumulator ---- */

export function emptyInspection(): AiProvenanceInspection {
  return {
    containsAiGenerated: false,
    standards: [],
    details: {},
  };
}

function addStandard(target: AiProvenanceInspection, standard: AiProvenanceStandard) {
  if (!target.standards.includes(standard)) target.standards.push(standard);
  target.containsAiGenerated = true;
}

function parseGb45438Json(raw: string): Gb45438AigcPayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<Gb45438AigcPayload> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (parsed.Label !== "1" && String(parsed.Label ?? "") !== "1") return undefined;
    return {
      Label: "1",
      ContentProducer: typeof parsed.ContentProducer === "string" ? parsed.ContentProducer : "",
      ProduceID: typeof parsed.ProduceID === "string" ? parsed.ProduceID : "",
      ReservedCode1: typeof parsed.ReservedCode1 === "string" ? parsed.ReservedCode1 : "",
      ContentPropagator: typeof parsed.ContentPropagator === "string" ? parsed.ContentPropagator : "",
      PropagateID: typeof parsed.PropagateID === "string" ? parsed.PropagateID : "",
      ReservedCode2: typeof parsed.ReservedCode2 === "string" ? parsed.ReservedCode2 : "",
    };
  } catch {
    return undefined;
  }
}

export function mergeC2paManifestInto(target: AiProvenanceInspection, manifest: Record<string, unknown> | undefined) {
  addStandard(target, "c2pa");
  if (!manifest) return;
  target.details.c2pa = manifest;
  if (typeof manifest.claim_generator === "string" && !target.generator) {
    target.generator = manifest.claim_generator;
  }
  const assertions = Array.isArray(manifest.assertions) ? manifest.assertions as Array<{ label?: unknown; data?: Record<string, unknown> }> : [];
  for (const assertion of assertions) {
    if (assertion?.label === "c2pa.actions" && Array.isArray(assertion.data?.actions)) {
      const action = assertion.data.actions[0] as {
        action?: unknown;
        when?: unknown;
        digitalSourceType?: unknown;
        parameters?: { modelUse?: unknown; contentKind?: unknown; humanEdited?: unknown };
      } | undefined;
      if (typeof action?.when === "string" && !target.generatedAt) target.generatedAt = action.when;
      if (typeof action?.digitalSourceType === "string") target.details.iptcDigitalSourceType = action.digitalSourceType;
      if (typeof action?.parameters?.modelUse === "string" && !target.modelUse) target.modelUse = action.parameters.modelUse;
      if (typeof action?.parameters?.contentKind === "string" && (aiContentKinds as readonly string[]).includes(action.parameters.contentKind)) {
        target.contentKind = action.parameters.contentKind as AiContentKind;
      }
      if (typeof action?.parameters?.humanEdited === "boolean") {
        target.humanEdited = action.parameters.humanEdited;
      } else if (action?.action === "c2pa.edited") {
        target.humanEdited = true;
      } else if (action?.action === "c2pa.created" && target.humanEdited === undefined) {
        target.humanEdited = false;
      }
    } else if (assertion?.label === "cn.gb45438.aigc" && assertion.data) {
      const gb = parseGb45438Json(JSON.stringify(assertion.data));
      if (gb) mergeGb45438Into(target, gb);
    }
  }
  const sig = manifest.signature_info as { issuer?: unknown; time?: unknown } | undefined;
  if (typeof sig?.issuer === "string" && sig.issuer && !target.serviceProviderCode) {
    target.serviceProviderCode = sig.issuer;
  }
  if (typeof sig?.time === "string" && !target.generatedAt) target.generatedAt = sig.time;
}

export function mergeGb45438Into(target: AiProvenanceInspection, gb: Gb45438AigcPayload) {
  addStandard(target, "gb45438");
  target.details.gb45438 = gb;
  if (gb.ContentProducer && !target.serviceProviderCode) target.serviceProviderCode = gb.ContentProducer;
  if (gb.ProduceID && !target.produceId) target.produceId = gb.ProduceID;
  if (gb.ReservedCode1 && !target.modelUse) target.modelUse = gb.ReservedCode1;
  if (gb.ReservedCode2 === "edited") target.humanEdited = true;
  else if (gb.ReservedCode2 === "generated" && target.humanEdited === undefined) target.humanEdited = false;
}

export function mergeXmpInto(target: AiProvenanceInspection, xmpText: string) {
  const digitalSourceMatch = /iptcExt:DigitalSourceType\s*=\s*"([^"]+)"/i.exec(xmpText)
    ?? /<iptcExt:DigitalSourceType[^>]*>([^<]+)<\/iptcExt:DigitalSourceType>/i.exec(xmpText);
  if (digitalSourceMatch) {
    const val = unescapeXml(digitalSourceMatch[1]);
    target.details.iptcDigitalSourceType = val;
    if (/trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|algorithmicMedia/i.test(val)) {
      addStandard(target, "iptc_xmp");
    }
  }
  const c2paAttr = /c2pa:manifest\s*=\s*"([^"]+)"/i.exec(xmpText);
  if (c2paAttr) {
    try {
      const parsed = JSON.parse(unescapeXml(c2paAttr[1])) as Record<string, unknown>;
      mergeC2paManifestInto(target, parsed);
    } catch {
      addStandard(target, "c2pa");
    }
  } else if (/xmlns:c2pa|c2pa:manifest|c2pa\.actions/i.test(xmpText)) {
    addStandard(target, "c2pa");
  }
  const aigcAttr = /aigc:AIGC\s*=\s*"([^"]+)"/i.exec(xmpText);
  if (aigcAttr) {
    const gb = parseGb45438Json(unescapeXml(aigcAttr[1]));
    if (gb) mergeGb45438Into(target, gb);
  }
  const creatorMatch = /xmp:CreatorTool\s*=\s*"([^"]+)"/i.exec(xmpText);
  if (creatorMatch && !target.generator) target.generator = unescapeXml(creatorMatch[1]);
  const createdMatch = /xmp:CreateDate\s*=\s*"([^"]+)"/i.exec(xmpText);
  if (createdMatch && !target.generatedAt) target.generatedAt = unescapeXml(createdMatch[1]);
}

export function mergeInspections(base: AiProvenanceInspection, incoming: AiProvenanceInspection): AiProvenanceInspection {
  if (!incoming.containsAiGenerated) return base;
  for (const std of incoming.standards) addStandard(base, std);
  if (!base.modelUse && incoming.modelUse) base.modelUse = incoming.modelUse;
  if (!base.generatedAt && incoming.generatedAt) base.generatedAt = incoming.generatedAt;
  if (base.humanEdited === undefined && incoming.humanEdited !== undefined) base.humanEdited = incoming.humanEdited;
  if (incoming.humanEdited === true) base.humanEdited = true;
  if (!base.serviceProviderCode && incoming.serviceProviderCode) base.serviceProviderCode = incoming.serviceProviderCode;
  if (!base.generator && incoming.generator) base.generator = incoming.generator;
  if (!base.contentKind && incoming.contentKind) base.contentKind = incoming.contentKind;
  if (!base.produceId && incoming.produceId) base.produceId = incoming.produceId;
  if (!base.details.c2pa && incoming.details.c2pa) base.details.c2pa = incoming.details.c2pa;
  if (!base.details.gb45438 && incoming.details.gb45438) base.details.gb45438 = incoming.details.gb45438;
  if (!base.details.iptcDigitalSourceType && incoming.details.iptcDigitalSourceType) {
    base.details.iptcDigitalSourceType = incoming.details.iptcDigitalSourceType;
  }
  if (incoming.details.sources?.length) {
    base.details.sources = [...new Set([...(base.details.sources ?? []), ...incoming.details.sources])];
  }
  return base;
}

/* ---- 1. PNG Metadata Encoder & Reader (caBX + tEXt AIGC + iTXt XMP) ---- */

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isPngBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 24 && bytesEqual(bytes, 0, PNG_SIG);
}

export function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = ascii(type);
  const crcInput = concatBytes(typeBytes, data);
  return concatBytes(u32be(data.byteLength), typeBytes, data, u32be(crc32(crcInput)));
}

export function embedPngAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isPngBytes(bytes)) return bytes;
  const gb = buildGb45438Payload(input);
  const jumbf = buildC2paJumbfBox({ ...input, mediaType: input.mediaType ?? "image/png" });
  const xmp = buildIptcXmpPacket({ ...input, mediaType: input.mediaType ?? "image/png" });

  const cabxChunk = makePngChunk("caBX", jumbf);
  const aigcChunk = makePngChunk("tEXt", concatBytes(ascii("AIGC\0"), encoder.encode(JSON.stringify(gb))));
  const xmpChunk = makePngChunk("iTXt", concatBytes(ascii("XML:com.adobe.xmp\0"), new Uint8Array([0, 0, 0, 0]), encoder.encode(xmp)));

  const kept: Uint8Array[] = [PNG_SIG];
  let offset = 8;
  let injected = false;
  while (offset + 12 <= bytes.byteLength) {
    const len = readU32be(bytes, offset);
    const total = 12 + len;
    if (offset + total > bytes.byteLength) break;
    const type = asciiAt(bytes, offset + 4, 4);
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    // Strip stale Open Workspace AI disclosure chunks before re-inserting cleanly before IEND.
    let skip = false;
    if (type === "caBX") {
      skip = true;
    } else if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && asciiAt(data, 0, nul) === "AIGC") skip = true;
    } else if (type === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && (asciiAt(data, 0, nul) === "XML:com.adobe.xmp" || asciiAt(data, 0, nul) === "AIGC")) skip = true;
    }
    if (type === "IEND") {
      kept.push(cabxChunk, aigcChunk, xmpChunk);
      injected = true;
    }
    if (!skip) kept.push(bytes.subarray(offset, offset + total));
    offset += total;
    if (type === "IEND") break;
  }
  if (!injected) kept.push(cabxChunk, aigcChunk, xmpChunk, makePngChunk("IEND", new Uint8Array(0)));
  return concatBytes(...kept);
}

export function inspectPngAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isPngBytes(bytes)) return result;
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const len = readU32be(bytes, offset);
    const total = 12 + len;
    if (offset + total > bytes.byteLength) break;
    const type = asciiAt(bytes, offset + 4, 4);
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    if (type === "caBX") {
      const parsed = parseC2paJumbfBox(data);
      if (parsed.validC2pa) mergeC2paManifestInto(result, parsed.manifest);
    } else if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const key = asciiAt(data, 0, nul);
        const val = decoder.decode(data.subarray(nul + 1));
        if (key === "AIGC") {
          const gb = parseGb45438Json(val);
          if (gb) mergeGb45438Into(result, gb);
        } else if (key === "XML:com.adobe.xmp") {
          mergeXmpInto(result, val);
        }
      }
    } else if (type === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 5 <= data.byteLength) {
        const key = asciiAt(data, 0, nul);
        const compressionFlag = data[nul + 1];
        if (compressionFlag === 0) {
          let cursor = nul + 3;
          const langEnd = data.indexOf(0, cursor);
          if (langEnd >= 0) {
            const transEnd = data.indexOf(0, langEnd + 1);
            if (transEnd >= 0) {
              const text = decoder.decode(data.subarray(transEnd + 1));
              if (key === "XML:com.adobe.xmp") mergeXmpInto(result, text);
              else if (key === "AIGC") {
                const gb = parseGb45438Json(text);
                if (gb) mergeGb45438Into(result, gb);
              }
            }
          }
        }
      }
    }
    offset += total;
    if (type === "IEND") break;
  }
  return result;
}

/* ---- 2. JPEG Metadata Encoder & Reader (APP11 JUMBF + APP1 XMP + COM AIGC) ---- */

export function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function makeJpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength + 2;
  return concatBytes(new Uint8Array([0xff, marker]), u16be(length), payload);
}

export function embedJpegAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isJpegBytes(bytes)) return bytes;
  const gb = buildGb45438Payload(input);
  const jumbf = buildC2paJumbfBox({ ...input, mediaType: input.mediaType ?? "image/jpeg" });
  const xmp = buildIptcXmpPacket({ ...input, mediaType: input.mediaType ?? "image/jpeg" });

  // JPEG XT APP11 (0xFFEB): "JP" + box instance (2B) + packet sequence (4B) + JUMBF box
  const app11Payload = concatBytes(ascii("JP"), u16be(1), u32be(1), jumbf);
  const app11Seg = makeJpegSegment(0xeb, app11Payload);
  const app1Seg = makeJpegSegment(0xe1, concatBytes(ascii("http://ns.adobe.com/xap/1.0/\0"), encoder.encode(xmp)));
  const comSeg = makeJpegSegment(0xfe, encoder.encode(`AIGC:${JSON.stringify(gb)}`));

  // Insert right after SOI (and after APP0 if present so JFIF remains first segment).
  let insertAt = 2;
  if (bytes.byteLength >= 6 && bytes[2] === 0xff && bytes[3] === 0xe0) {
    const app0Len = readU16be(bytes, 4);
    if (app0Len >= 2 && 4 + app0Len <= bytes.byteLength) insertAt = 4 + app0Len;
  }
  return concatBytes(bytes.subarray(0, insertAt), app11Seg, app1Seg, comSeg, bytes.subarray(insertAt));
}

export function inspectJpegAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isJpegBytes(bytes)) return result;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) break;
    const length = readU16be(bytes, offset);
    if (length < 2 || offset + length > bytes.byteLength) break;
    const payload = bytes.subarray(offset + 2, offset + length);
    if (marker === 0xeb) {
      const parsed = parseC2paJumbfBox(payload);
      if (parsed.validC2pa) mergeC2paManifestInto(result, parsed.manifest);
    } else if (marker === 0xe1) {
      const xmpPrefix = "http://ns.adobe.com/xap/1.0/\0";
      if (payload.byteLength > xmpPrefix.length && asciiAt(payload, 0, xmpPrefix.length) === xmpPrefix) {
        mergeXmpInto(result, decoder.decode(payload.subarray(xmpPrefix.length)));
      }
    } else if (marker === 0xfe) {
      const text = decoder.decode(payload).trim();
      const rawJson = text.startsWith("AIGC:") ? text.slice(5).trim() : text;
      const gb = parseGb45438Json(rawJson);
      if (gb) mergeGb45438Into(result, gb);
    }
    offset += length;
  }
  return result;
}

/* ---- 3. WebP Metadata Encoder & Reader (RIFF C2PA + XMP ) ---- */

export function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 16 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP";
}

function makeRiffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.byteLength % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0);
  return concatBytes(ascii(fourcc), u32le(data.byteLength), data, pad);
}

function webpCanvasSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 25) return undefined;
  const tag = asciiAt(bytes, 12, 4);
  if (tag === "VP8L" && bytes[20] === 0x2f) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (bytes.byteLength < 30) return undefined;
  if (tag === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
  }
  if (tag === "VP8X") {
    return {
      width: (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1,
      height: (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1,
    };
  }
  return undefined;
}

export function embedWebpAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isWebpBytes(bytes)) return bytes;
  const jumbf = buildC2paJumbfBox({ ...input, mediaType: input.mediaType ?? "image/webp" });
  const xmp = encoder.encode(buildIptcXmpPacket({ ...input, mediaType: input.mediaType ?? "image/webp" }));
  const xmpChunk = makeRiffChunk("XMP ", xmp);
  const c2paChunk = makeRiffChunk("C2PA", jumbf);

  const chunks: Uint8Array[] = [];
  const firstTag = asciiAt(bytes, 12, 4);
  let hasVp8x = firstTag === "VP8X";
  if (!hasVp8x) {
    const dims = webpCanvasSize(bytes);
    if (dims) {
      const vp8xPayload = new Uint8Array(10);
      vp8xPayload[0] = 0x04; // XMP flag
      const w = Math.max(0, dims.width - 1);
      const h = Math.max(0, dims.height - 1);
      vp8xPayload[4] = w & 0xff;
      vp8xPayload[5] = (w >>> 8) & 0xff;
      vp8xPayload[6] = (w >>> 16) & 0xff;
      vp8xPayload[7] = h & 0xff;
      vp8xPayload[8] = (h >>> 8) & 0xff;
      vp8xPayload[9] = (h >>> 16) & 0xff;
      chunks.push(makeRiffChunk("VP8X", vp8xPayload));
      hasVp8x = true;
    }
  }
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const tag = asciiAt(bytes, offset, 4);
    const size = readU32le(bytes, offset + 4);
    const padded = size + (size % 2);
    if (offset + 8 + size > bytes.byteLength) break;
    if (tag !== "XMP " && tag !== "C2PA") {
      const data = bytes.slice(offset + 8, offset + 8 + size);
      if (tag === "VP8X" && data.byteLength >= 10) data[0] = data[0] | 0x04;
      chunks.push(makeRiffChunk(tag, data));
    }
    offset += 8 + padded;
  }
  chunks.push(xmpChunk, c2paChunk);
  const body = concatBytes(ascii("WEBP"), ...chunks);
  return concatBytes(ascii("RIFF"), u32le(body.byteLength), body);
}

export function inspectWebpAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isWebpBytes(bytes)) return result;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const tag = asciiAt(bytes, offset, 4);
    const size = readU32le(bytes, offset + 4);
    const padded = size + (size % 2);
    if (offset + 8 + size > bytes.byteLength) break;
    const data = bytes.subarray(offset + 8, offset + 8 + size);
    if (tag === "C2PA") {
      const parsed = parseC2paJumbfBox(data);
      if (parsed.validC2pa) mergeC2paManifestInto(result, parsed.manifest);
    } else if (tag === "XMP ") {
      mergeXmpInto(result, decoder.decode(data));
    }
    offset += 8 + padded;
  }
  return result;
}

/* ---- 4. Audio / Video Encoders & Readers (WAV, MP3, MP4/M4A, WebM/OGG) ---- */

export function isWavBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WAVE";
}

export function embedWavAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isWavBytes(bytes)) return bytes;
  const metaInput = { ...input, contentKind: input.contentKind ?? ("audio" as const), mediaType: input.mediaType ?? "audio/wav" };
  const gb = buildGb45438Payload(metaInput);
  const jumbf = buildC2paJumbfBox(metaInput);
  const xmp = buildIptcXmpPacket(metaInput);

  const infoSub = makeRiffChunk("IAIG", encoder.encode(JSON.stringify(gb)));
  const listChunk = makeRiffChunk("LIST", concatBytes(ascii("INFO"), infoSub));
  const ixmlChunk = makeRiffChunk("iXML", encoder.encode(`<BWFXML><AIGC>${escapeXml(JSON.stringify(gb))}</AIGC>${xmp}</BWFXML>`));
  const c2paChunk = makeRiffChunk("C2PA", jumbf);

  const existingBody = bytes.subarray(12);
  const padExisting = existingBody.byteLength % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0);
  const body = concatBytes(ascii("WAVE"), existingBody, padExisting, listChunk, ixmlChunk, c2paChunk);
  return concatBytes(ascii("RIFF"), u32le(body.byteLength), body);
}

export function inspectWavAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isWavBytes(bytes)) return result;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const tag = asciiAt(bytes, offset, 4);
    const size = readU32le(bytes, offset + 4);
    const padded = size + (size % 2);
    if (offset + 8 + size > bytes.byteLength) break;
    const data = bytes.subarray(offset + 8, offset + 8 + size);
    if (tag === "C2PA") {
      const parsed = parseC2paJumbfBox(data);
      if (parsed.validC2pa) mergeC2paManifestInto(result, parsed.manifest);
    } else if (tag === "iXML") {
      const text = decoder.decode(data);
      mergeXmpInto(result, text);
      const m = /<AIGC>([^<]+)<\/AIGC>/i.exec(text);
      if (m) {
        const gb = parseGb45438Json(unescapeXml(m[1]));
        if (gb) mergeGb45438Into(result, gb);
      }
    } else if (tag === "LIST" && data.byteLength >= 4 && asciiAt(data, 0, 4) === "INFO") {
      let sub = 4;
      while (sub + 8 <= data.byteLength) {
        const stag = asciiAt(data, sub, 4);
        const ssize = readU32le(data, sub + 4);
        if (sub + 8 + ssize > data.byteLength) break;
        if (stag === "IAIG") {
          const gb = parseGb45438Json(decoder.decode(data.subarray(sub + 8, sub + 8 + ssize)).replace(/\0+$/, ""));
          if (gb) mergeGb45438Into(result, gb);
        }
        sub += 8 + ssize + (ssize % 2);
      }
    }
    offset += 8 + padded;
  }
  return result;
}

export function isMp3Bytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 3) return false;
  if (asciiAt(bytes, 0, 3) === "ID3") return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

function encodeSynchsafe(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 21) & 0x7f,
    (value >>> 14) & 0x7f,
    (value >>> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function decodeSynchsafe(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] & 0x7f) << 21) | ((bytes[offset + 1] & 0x7f) << 14) | ((bytes[offset + 2] & 0x7f) << 7) | (bytes[offset + 3] & 0x7f);
}

function makeId3TxxxFrame(description: string, value: string, version: 3 | 4 = 3): Uint8Array {
  // Encoding 3 = UTF-8
  const body = concatBytes(new Uint8Array([3]), encoder.encode(description), new Uint8Array([0]), encoder.encode(value));
  const sizeBytes = version === 4 ? encodeSynchsafe(body.byteLength) : u32be(body.byteLength);
  return concatBytes(ascii("TXXX"), sizeBytes, new Uint8Array([0, 0]), body);
}

export function embedMp3AiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isMp3Bytes(bytes)) return bytes;
  const metaInput = { ...input, contentKind: input.contentKind ?? ("audio" as const), mediaType: input.mediaType ?? "audio/mpeg" };
  const manifest = buildC2paManifestPayload(metaInput);
  const gb = manifest.assertions[2].data;

  let existingFrames: Uint8Array = new Uint8Array(0);
  let audioStart = 0;
  let id3Version: 3 | 4 = 3;
  if (bytes.byteLength >= 10 && asciiAt(bytes, 0, 3) === "ID3") {
    const major = bytes[3];
    const flags = bytes[5];
    const tagSize = decodeSynchsafe(bytes, 6);
    if ((major === 3 || major === 4) && (flags & 0x80) === 0 && 10 + tagSize <= bytes.byteLength) {
      id3Version = major;
      let start = 10;
      const end = 10 + tagSize;
      if ((flags & 0x40) !== 0 && start + 4 <= end) {
        const extSize = major === 4 ? decodeSynchsafe(bytes, start) : readU32be(bytes, start) + 4;
        if (extSize >= 4 && start + extSize <= end) start += extSize;
      }
      // Trim trailing NUL padding so appended TXXX frames are immediately reachable.
      let cursor = start;
      let framesCount = 0;
      while (cursor + 10 <= end && framesCount < 1024) {
        const frameId = asciiAt(bytes, cursor, 4);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const frameSize = major === 4 ? decodeSynchsafe(bytes, cursor + 4) : readU32be(bytes, cursor + 4);
        if (frameSize === 0 || cursor + 10 + frameSize > end) break;
        framesCount++;
        cursor += 10 + frameSize;
      }
      existingFrames = bytes.subarray(start, cursor);
      const footerLen = major === 4 && (flags & 0x10) !== 0 && end + 10 <= bytes.byteLength ? 10 : 0;
      audioStart = end + footerLen;
    }
  }
  const frameAigc = makeId3TxxxFrame("AIGC", JSON.stringify(gb), id3Version);
  const frameC2pa = makeId3TxxxFrame("C2PA", JSON.stringify(manifest), id3Version);
  const frames = concatBytes(existingFrames, frameAigc, frameC2pa);
  const header = concatBytes(ascii("ID3"), new Uint8Array([id3Version, 0, 0]), encodeSynchsafe(frames.byteLength));
  return concatBytes(header, frames, bytes.subarray(audioStart));
}

export function inspectMp3AiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (bytes.byteLength < 10 || asciiAt(bytes, 0, 3) !== "ID3") return result;
  const major = bytes[3];
  if (major !== 3 && major !== 4) return result;
  const flags = bytes[5];
  const tagSize = decodeSynchsafe(bytes, 6);
  const end = Math.min(bytes.byteLength, 10 + tagSize);
  let offset = 10;
  if ((flags & 0x40) !== 0 && offset + 4 <= end) {
    const extSize = major === 4 ? decodeSynchsafe(bytes, offset) : readU32be(bytes, offset) + 4;
    if (extSize >= 4 && offset + extSize <= end) offset += extSize;
  }
  let framesVisited = 0;
  while (offset + 10 <= end && framesVisited < 1024) {
    const frameId = asciiAt(bytes, offset, 4);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
    const frameSize = major === 4 ? decodeSynchsafe(bytes, offset + 4) : readU32be(bytes, offset + 4);
    if (frameSize === 0 || offset + 10 + frameSize > end) break;
    framesVisited++;
    if (frameId === "TXXX") {
      const data = bytes.subarray(offset + 10, offset + 10 + frameSize);
      const nul = data.indexOf(0, 1);
      if (nul > 1) {
        const desc = decoder.decode(data.subarray(1, nul));
        const val = decoder.decode(data.subarray(nul + 1));
        if (desc === "AIGC") {
          const gb = parseGb45438Json(val);
          if (gb) mergeGb45438Into(result, gb);
        } else if (desc === "C2PA") {
          try {
            mergeC2paManifestInto(result, JSON.parse(val) as Record<string, unknown>);
          } catch {
            addStandard(result, "c2pa");
          }
        }
      }
    }
    offset += 10 + frameSize;
  }
  return result;
}

export function isMp4Bytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && asciiAt(bytes, 4, 4) === "ftyp";
}

export function embedMp4AiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isMp4Bytes(bytes)) return bytes;
  const metaInput = { ...input, contentKind: input.contentKind ?? ("media" as const), mediaType: input.mediaType ?? "video/mp4" };
  const jumbf = buildC2paJumbfBox(metaInput);
  const gb = buildGb45438Payload(metaInput);

  // Top-level ISO BMFF uuid box with C2PA BMFF UUID + JUMBF
  const uuidPayload = concatBytes(C2PA_BMFF_UUID, jumbf);
  const uuidBox = concatBytes(u32be(8 + uuidPayload.byteLength), ascii("uuid"), uuidPayload);
  // Top-level udta box carrying aigc box with GB 45438 JSON
  const aigcData = encoder.encode(JSON.stringify(gb));
  const aigcBox = concatBytes(u32be(8 + aigcData.byteLength), ascii("aigc"), aigcData);
  const udtaBox = concatBytes(u32be(8 + aigcBox.byteLength), ascii("udta"), aigcBox);
  return concatBytes(bytes, uuidBox, udtaBox);
}

const MAX_MP4_BOXES = 512;
const MAX_MP4_DEPTH = 4;

function walkMp4Boxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  depth: number,
  budget: { boxes: number },
  result: AiProvenanceInspection,
): void {
  if (depth > MAX_MP4_DEPTH) return;
  let offset = start;
  while (offset + 8 <= end && budget.boxes < MAX_MP4_BOXES) {
    const rawSize = readU32be(bytes, offset);
    const type = asciiAt(bytes, offset + 4, 4);
    let headerLen = 8;
    let boxSize: number;
    if (rawSize === 0) {
      boxSize = end - offset;
    } else if (rawSize === 1) {
      if (offset + 16 > end) break;
      const hi = readU32be(bytes, offset + 8);
      const lo = readU32be(bytes, offset + 12);
      const ext = hi * 0x100000000 + lo;
      if (!Number.isSafeInteger(ext) || ext < 16) break;
      headerLen = 16;
      boxSize = ext;
    } else {
      boxSize = rawSize;
    }
    if (boxSize < headerLen || offset + boxSize > end) break;
    budget.boxes++;

    const payloadStart = offset + headerLen;
    const payloadEnd = offset + boxSize;
    if (type === "uuid" && payloadEnd - payloadStart >= 16) {
      const payload = bytes.subarray(payloadStart, payloadEnd);
      if (bytesEqual(payload, 0, C2PA_BMFF_UUID) || bytesEqual(payload, 0, C2PA_JUMBF_UUID)) {
        const parsed = parseC2paJumbfBox(payload.subarray(16));
        mergeC2paManifestInto(result, parsed.manifest);
      }
    } else if (type === "aigc") {
      const gb = parseGb45438Json(decoder.decode(bytes.subarray(payloadStart, payloadEnd)));
      if (gb) mergeGb45438Into(result, gb);
    } else if (type === "moov" || type === "udta" || type === "trak") {
      walkMp4Boxes(bytes, payloadStart, payloadEnd, depth + 1, budget, result);
    } else if (type === "meta") {
      // ISO BMFF `meta` is a FullBox with 4 bytes of version/flags; QuickTime `meta` has children immediately.
      const childStart = payloadStart + 4 <= payloadEnd && readU32be(bytes, payloadStart) === 0
        ? payloadStart + 4
        : payloadStart;
      walkMp4Boxes(bytes, childStart, payloadEnd, depth + 1, budget, result);
    }
    offset += boxSize;
  }
}

export function inspectMp4AiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isMp4Bytes(bytes)) return result;
  walkMp4Boxes(bytes, 0, bytes.byteLength, 0, { boxes: 0 }, result);
  return result;
}

export function isWebmOrOggBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  // OGG "OggS" or WebM/Matroska EBML header 0x1A 0x45 0xDF 0xA3
  return asciiAt(bytes, 0, 4) === "OggS" || (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3);
}

export function embedWebmOrOggAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isWebmOrOggBytes(bytes)) return bytes;
  const metaInput = { ...input, contentKind: input.contentKind ?? ("audio" as const) };
  const manifest = buildC2paManifestPayload(metaInput);
  const gb = manifest.assertions[2].data;
  const tagText = `AIGC=${JSON.stringify(gb)}\nC2PA=${JSON.stringify(manifest)}\n`;
  const tagBytes = encoder.encode(tagText);
  if (asciiAt(bytes, 0, 4) === "OggS") {
    // Append a trailing OGG metadata comment marker packet cleanly wrapped in a minimal comment block.
    const marker = encoder.encode("\0OW_AIGC_META\0");
    return concatBytes(bytes, marker, u32be(tagBytes.byteLength), tagBytes);
  }
  // WebM / Matroska EBML Void/Tags-safe trailing metadata block.
  const marker = encoder.encode("\0OW_WEBM_AIGC\0");
  return concatBytes(bytes, marker, u32be(tagBytes.byteLength), tagBytes);
}

export function inspectWebmOrOggAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isWebmOrOggBytes(bytes)) return result;
  const text = decoder.decode(bytes);
  const aigcMatch = /AIGC=(\{[^\r\n]+\})/.exec(text);
  if (aigcMatch) {
    const gb = parseGb45438Json(aigcMatch[1]);
    if (gb) mergeGb45438Into(result, gb);
  }
  const c2paMatch = /C2PA=(\{[^\r\n]+\})/.exec(text);
  if (c2paMatch) {
    try {
      mergeC2paManifestInto(result, JSON.parse(c2paMatch[1]) as Record<string, unknown>);
    } catch {
      addStandard(result, "c2pa");
    }
  }
  return result;
}

/* ---- 5. PDF Metadata Encoder & Reader (Incremental XMP + /Info /AIGC /C2PA) ---- */

export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 8 && asciiAt(bytes, 0, 5) === "%PDF-";
}

function pdfStringLiteral(value: string): string {
  return `(${value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/\r/g, "\\r").replace(/\n/g, "\\n")})`;
}

function unescapePdfStringLiteral(value: string): string {
  return value.replace(/\\([()\\rn])/g, (_, ch: string) => ch === "r" ? "\r" : ch === "n" ? "\n" : ch);
}

function pdfOffsetEntry(offset: number): string {
  return `${String(offset).padStart(10, "0")} 00000 n \n`;
}

/**
 * Appends a PDF incremental update containing an uncompressed XMP `/Type /Metadata /Subtype /XML`
 * stream and a `/Info` dictionary with `/AIGC`, `/C2PA`, and `/DigitalSourceType`, preserving the
 * original PDF bytes verbatim and keeping the xref/trailer valid.
 */
export function embedPdfAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  if (!isPdfBytes(bytes)) return bytes;
  const metaInput = { ...input, mediaType: "application/pdf" };
  const manifest = buildC2paManifestPayload(metaInput);
  const gb = manifest.assertions[2].data;
  const xmp = buildIptcXmpPacket(metaInput);
  const xmpBytes = encoder.encode(xmp);

  const latin = new TextDecoder("latin1").decode(bytes);
  const startXrefMatch = /startxref\s+(\d+)\s+%%EOF/g;
  let prevXref = 0;
  for (const m of latin.matchAll(startXrefMatch)) prevXref = Number(m[1]);

  // Extract highest /Size and /Root from the latest trailer or XRef stream dictionary.
  let maxSize = 0;
  for (const m of latin.matchAll(/\/Size\s+(\d+)/g)) {
    const n = Number(m[1]);
    if (n > maxSize) maxSize = n;
  }
  let rootRef: string | undefined;
  for (const m of latin.matchAll(/\/Root\s+(\d+\s+\d+\s+R)/g)) rootRef = m[1];
  const hasClassicTrailer = /\btrailer\s*<</.test(latin);

  if (!maxSize || !rootRef || !prevXref) {
    // Minimal synthetic PDF or unusual layout: append PDF comment-safe metadata block before EOF.
    const commentBlock = encoder.encode(
      `\n% OW-AIGC: ${JSON.stringify(gb)}\n% OW-C2PA: ${JSON.stringify(manifest)}\n% ${xmp}\n`,
    );
    return concatBytes(bytes, commentBlock);
  }

  const infoObjNum = maxSize;
  const xmpObjNum = maxSize + 1;
  const newSize = maxSize + 2;

  const prefix = bytes[bytes.byteLength - 1] === 0x0a ? bytes : concatBytes(bytes, ascii("\n"));
  const baseOffset = prefix.byteLength;

  const infoObjStr = [
    `${infoObjNum} 0 obj`,
    `<<`,
    `/Producer ${pdfStringLiteral(AI_DISCLOSURE_GENERATOR)}`,
    `/AIGC ${pdfStringLiteral(JSON.stringify(gb))}`,
    `/C2PA ${pdfStringLiteral(JSON.stringify(manifest))}`,
    `/DigitalSourceType ${pdfStringLiteral(IPTC_TRAINED_ALGORITHMIC_MEDIA)}`,
    `/Metadata ${xmpObjNum} 0 R`,
    `>>`,
    `endobj\n`,
  ].join("\n");
  const infoObjBytes = encoder.encode(infoObjStr);
  const infoOffset = baseOffset;

  const xmpHead = encoder.encode(`${xmpObjNum} 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${xmpBytes.byteLength} >>\nstream\n`);
  const xmpTail = encoder.encode(`\nendstream\nendobj\n`);
  const xmpObjBytes = concatBytes(xmpHead, xmpBytes, xmpTail);
  const xmpOffset = infoOffset + infoObjBytes.byteLength;

  if (hasClassicTrailer) {
    const xrefOffset = xmpOffset + xmpObjBytes.byteLength;
    const xrefStr = [
      `xref`,
      `${infoObjNum} 2`,
      pdfOffsetEntry(infoOffset).replace(/\n$/, ""),
      pdfOffsetEntry(xmpOffset).replace(/\n$/, ""),
      `trailer`,
      `<< /Size ${newSize} /Root ${rootRef} /Info ${infoObjNum} 0 R /Prev ${prevXref} >>`,
      `startxref`,
      `${xrefOffset}`,
      `%%EOF\n`,
    ].join("\n");
    return concatBytes(prefix, infoObjBytes, xmpObjBytes, encoder.encode(xrefStr));
  }

  // PDF 1.5+ cross-reference stream incremental update (uncompressed /W [1 4 1]).
  const xrefObjNum = maxSize + 2;
  const xrefStreamOffset = xmpOffset + xmpObjBytes.byteLength;
  const entryOf = (off: number) => new Uint8Array([
    1,
    (off >>> 24) & 0xff,
    (off >>> 16) & 0xff,
    (off >>> 8) & 0xff,
    off & 0xff,
    0,
  ]);
  const xrefData = concatBytes(entryOf(infoOffset), entryOf(xmpOffset), entryOf(xrefStreamOffset));
  const xrefHead = encoder.encode(
    `${xrefObjNum} 0 obj\n<< /Type /XRef /Size ${xrefObjNum + 1} /W [1 4 1] /Index [${infoObjNum} 3] /Root ${rootRef} /Info ${infoObjNum} 0 R /Prev ${prevXref} /Length ${xrefData.byteLength} >>\nstream\n`,
  );
  const xrefTail = encoder.encode(`\nendstream\nendobj\nstartxref\n${xrefStreamOffset}\n%%EOF\n`);
  return concatBytes(prefix, infoObjBytes, xmpObjBytes, xrefHead, xrefData, xrefTail);
}

const MAX_PDF_PAREN_STRING = 65_536;

function readPdfParenString(text: string, startAfterKey: number): string | undefined {
  let i = startAfterKey;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== "(") return undefined;
  i++;
  let depth = 1;
  let out = "";
  while (i < text.length && depth > 0) {
    if (out.length >= MAX_PDF_PAREN_STRING) return undefined;
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) break;
    }
    out += ch;
    i++;
  }
  return depth === 0 ? unescapePdfStringLiteral(out) : undefined;
}

export function inspectPdfAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  if (!isPdfBytes(bytes)) return result;
  const text = decoder.decode(bytes);

  const aigcIdx = text.lastIndexOf("/AIGC");
  if (aigcIdx >= 0) {
    const raw = readPdfParenString(text, aigcIdx + 5);
    if (raw) {
      const gb = parseGb45438Json(raw);
      if (gb) mergeGb45438Into(result, gb);
    }
  }
  const c2paIdx = text.lastIndexOf("/C2PA");
  if (c2paIdx >= 0) {
    const raw = readPdfParenString(text, c2paIdx + 5);
    if (raw) {
      try {
        mergeC2paManifestInto(result, JSON.parse(raw) as Record<string, unknown>);
      } catch {
        addStandard(result, "c2pa");
      }
    }
  }
  const commentAigc = /% OW-AIGC:\s*(\{[^\r\n]+\})/.exec(text);
  if (commentAigc) {
    const gb = parseGb45438Json(commentAigc[1]);
    if (gb) mergeGb45438Into(result, gb);
  }
  const commentC2pa = /% OW-C2PA:\s*(\{[^\r\n]+\})/.exec(text);
  if (commentC2pa) {
    try {
      mergeC2paManifestInto(result, JSON.parse(commentC2pa[1]) as Record<string, unknown>);
    } catch {
      addStandard(result, "c2pa");
    }
  }
  const xmpStart = text.indexOf("<x:xmpmeta");
  const xmpEnd = xmpStart >= 0 ? text.indexOf("</x:xmpmeta>", xmpStart) : -1;
  if (xmpStart >= 0 && xmpEnd > xmpStart) {
    mergeXmpInto(result, text.slice(xmpStart, xmpEnd + 12));
  }
  // Also scan embedded raw JPEG/PNG/C2PA JUMBF objects inside the PDF stream (e.g. embedded slide PNG/JPEG)!
  const embedded = parseC2paJumbfBox(bytes);
  if (embedded.validC2pa) mergeC2paManifestInto(result, embedded.manifest);
  return result;
}

/* ---- 6. HTML Metadata & Disclosure Injector / Reader (Sites & Exports) ---- */

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Removes only the notice inserted by this renderer, preserving authored notes. */
export function withoutHtmlAiBanner(html: string): string {
  return html.replace(
    /<div\s+data-open-workspace-ai-banner="true"\s+data-testid="published-ai-disclosure-banner"[^>]*>[^<]*<\/div>\s*/gi,
    "",
  );
}

export function embedHtmlAiDisclosure(
  html: string,
  input: AiProvenanceMetadataInput & { explicitBanner?: boolean; explicitLabel?: string; implicitMetadata?: boolean },
): string {
  let output = html;
  const includeImplicit = input.implicitMetadata !== false;

  // Strip previous Open Workspace AI disclosure meta tags before re-inserting so updates are idempotent.
  output = output
    .replace(/<meta\s+name="ai-generated-content"[^>]*>\s*/gi, "")
    .replace(/<meta\s+name="aigc"[^>]*>\s*/gi, "")
    .replace(/<script\s+type="application\/ld\+json"\s+data-open-workspace-ai-disclosure="c2pa">[\s\S]*?<\/script>\s*/gi, "");

  if (includeImplicit) {
    const metaInput = { ...input, contentKind: input.contentKind ?? ("published" as const), mediaType: "text/html" };
    const manifest = buildC2paManifestPayload(metaInput);
    const gb = manifest.assertions[2].data;
    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "CreativeWork",
      creator: { "@type": "SoftwareApplication", name: AI_DISCLOSURE_GENERATOR },
      digitalSourceType: IPTC_TRAINED_ALGORITHMIC_MEDIA,
      aiDisclosure: {
        c2pa: manifest,
        gb45438: gb,
      },
    };
    const safeJsonLd = JSON.stringify(jsonLd).replace(/</g, "\\u003c");
    const headTags = [
      `<meta name="ai-generated-content" content="true" data-model-use="${escapeHtmlAttr(sanitizeModelUse(input.modelUse))}" data-generator="${AI_DISCLOSURE_GENERATOR}">`,
      `<meta name="aigc" content="${escapeHtmlAttr(JSON.stringify(gb))}">`,
      `<script type="application/ld+json" data-open-workspace-ai-disclosure="c2pa">${safeJsonLd}</script>`,
    ].join("\n");

    if (/<\/head>/i.test(output)) {
      output = output.replace(/<\/head>/i, () => `${headTags}\n</head>`);
    } else if (/<head[^>]*>/i.test(output)) {
      output = output.replace(/<head[^>]*>/i, (m) => `${m}\n${headTags}`);
    } else {
      output = `${headTags}\n${output}`;
    }
  }

  output = withoutHtmlAiBanner(output);

  if (input.explicitBanner) {
    const label = escapeHtmlAttr(input.explicitLabel?.trim() || defaultExplicitLabel());
    const banner = `<div data-open-workspace-ai-banner="true" data-testid="published-ai-disclosure-banner" role="note" style="padding:6px 12px;font:500 12px/1.4 system-ui,sans-serif;background:#f1f3f4;color:#202124;border-bottom:1px solid #dadce0;text-align:center;">${label}</div>`;
    if (/<body[^>]*>/i.test(output)) {
      output = output.replace(/<body[^>]*>/i, (m) => `${m}\n${banner}`);
    } else {
      output = `${banner}\n${output}`;
    }
  }
  return output;
}

export function inspectHtmlAiDisclosure(html: string): AiProvenanceInspection {
  const result = emptyInspection();
  const aigcMeta = /<meta\s+[^>]*name=["']aigc["'][^>]*content=["']([^"']+)["'][^>]*>/i.exec(html)
    ?? /<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']aigc["'][^>]*>/i.exec(html);
  if (aigcMeta) {
    const gb = parseGb45438Json(unescapeHtmlAttr(aigcMeta[1]));
    if (gb) mergeGb45438Into(result, gb);
  }
  const ldMatch = /<script\s+[^>]*data-open-workspace-ai-disclosure=["']c2pa["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (ldMatch) {
    try {
      const parsed = JSON.parse(ldMatch[1]) as { aiDisclosure?: { c2pa?: Record<string, unknown>; gb45438?: Gb45438AigcPayload }; digitalSourceType?: string };
      if (parsed.aiDisclosure?.c2pa) mergeC2paManifestInto(result, parsed.aiDisclosure.c2pa);
      if (parsed.aiDisclosure?.gb45438) mergeGb45438Into(result, parsed.aiDisclosure.gb45438);
      if (parsed.digitalSourceType && /trainedAlgorithmicMedia/i.test(parsed.digitalSourceType)) {
        result.details.iptcDigitalSourceType = parsed.digitalSourceType;
        addStandard(result, "iptc_xmp");
      }
    } catch {
      addStandard(result, "c2pa");
    }
  }
  const genMeta = /<meta\s+[^>]*name=["']ai-generated-content["'][^>]*>/i.exec(html);
  if (genMeta) {
    addStandard(result, "iptc_xmp");
    const useMatch = /data-model-use=["']([^"']+)["']/i.exec(genMeta[0]);
    if (useMatch && !result.modelUse) result.modelUse = unescapeHtmlAttr(useMatch[1]);
  }
  return result;
}

/* ---- Core Unified Inspector (Non-ZIP formats) ---- */

export function inspectCoreAiProvenance(bytes: Uint8Array, mediaType?: string, filename?: string): AiProvenanceInspection {
  if (!bytes || bytes.byteLength === 0) return emptyInspection();
  if (isPngBytes(bytes)) return inspectPngAiMetadata(bytes);
  if (isJpegBytes(bytes)) return inspectJpegAiMetadata(bytes);
  if (isWebpBytes(bytes)) return inspectWebpAiMetadata(bytes);
  if (isWavBytes(bytes)) return inspectWavAiMetadata(bytes);
  if (isMp4Bytes(bytes)) return inspectMp4AiMetadata(bytes);
  if (isPdfBytes(bytes)) return inspectPdfAiMetadata(bytes);
  if (isWebmOrOggBytes(bytes)) return inspectWebmOrOggAiMetadata(bytes);
  if (isMp3Bytes(bytes)) return inspectMp3AiMetadata(bytes);
  const lowerMime = (mediaType ?? "").toLowerCase();
  const lowerName = (filename ?? "").toLowerCase();
  if (lowerMime.includes("html") || lowerName.endsWith(".html") || lowerName.endsWith(".htm")) {
    return inspectHtmlAiDisclosure(decoder.decode(bytes));
  }
  // Generic fallback: check for embedded XMP packet or C2PA JUMBF UUID in arbitrary formats.
  const result = emptyInspection();
  const jumbf = parseC2paJumbfBox(bytes);
  if (jumbf.validC2pa) mergeC2paManifestInto(result, jumbf.manifest);
  const text = decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, 256 * 1024)));
  if (text.includes("<x:xmpmeta") || text.includes("iptcExt:DigitalSourceType")) {
    mergeXmpInto(result, text);
  }
  return result;
}
