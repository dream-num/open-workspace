import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { instantSchema, localeTagSchema, type Instant, type LocaleTag, type TranslationState } from "./localization.ts";

/*
 * An organization's language packs (GLB-022 to GLB-024, G3.2). The workspace ships a catalog per module and language
 * with each release (`bundled`). On top of it an organization's administrators publish a pack per language: texts by
 * message id that take the place of the release's (GLB-023: the organization's published texts, then the module's
 * pack for the language, then the fallback). Where the deployment manages its packs (`managed`), a pack may also hold
 * the texts of a language the release has none of yet, which is how the other 17 are translated and reviewed.
 *
 * Each entry keeps the English source it was translated from. The page uses an entry only while that is still the
 * source of its release, so that a module's upgrade turns a changed message back to its fallback instead of showing
 * a translation of something else (GLB-024). A pack changes texts and nothing else: it holds no ids of capabilities,
 * error codes, actions or settings, and a text cannot carry markup (GLB-020, GLB-023).
 *
 * Publishing is versioned: a pack names the version it replaces and an older one conflicts (GAT-08). A rollback
 * publishes an earlier version's texts again as a new version, so history only grows. The version is part of the
 * organization's `catalogRevision`, which caches are keyed by.
 */

/** How the deployment's packs are provided (`WORKSPACE_I18N_CATALOG_MODE`). */
export type CatalogMode = "bundled" | "managed";
export const catalogModes: readonly CatalogMode[] = ["bundled", "managed"];

/** One message of a pack: the text it shows and the English source it was written for. */
export interface PackEntry {
  /** The English source text the translation was made from, as the release's English catalog has it. */
  source: string;
  /** The text in the pack's language, in ICU MessageFormat with the same arguments as the source. */
  text: string;
  /** A person checked it (GLB-024). Machine translation is a draft until someone does. */
  reviewed: boolean;
}

/** What an administrator sends to check or publish. */
export interface LanguagePackDraft {
  locale: LocaleTag;
  /** By message id, such as `drive.moveToTrash`. */
  entries: Record<string, PackEntry>;
  /** The id of the organization's glossary whose terms the texts are checked against, from English to this language. */
  glossary?: string;
}

/**
 * `override`: the release has the language's texts and the pack changes some (GLB-023). `managed`: the release has
 * none of the language's own yet and the pack provides them (GLB-022), possible only where the deployment manages
 * its packs.
 */
export type PackKind = "override" | "managed";

/** One published version of a pack, without its texts. */
export interface LanguagePackVersion {
  locale: LocaleTag;
  version: number;
  kind: PackKind;
  /** SHA-256 of the pack's entries in a canonical order: two versions with the same texts have the same hash. */
  hash: string;
  entries: number;
  reviewed: number;
  glossary?: string;
  /** Set when this version is a rollback: the earlier version whose texts it publishes again. */
  restores?: number;
  publishedBy: string;
  publishedAt: Instant;
}

/** A published version with its texts, and the pack's history. */
export interface LanguagePackView {
  current: LanguagePackVersion;
  entries: Record<string, PackEntry>;
  /** Every version, newest first. */
  history: LanguagePackVersion[];
}

/** A reason a pack is refused (`problems`) or a remark that does not stop it (`warnings`). */
export interface PackFinding {
  /** The message id, when it is about one message. */
  id?: string;
  code: "locale" | "mode" | "id" | "syntax" | "arguments" | "markup" | "empty" | "glossary";
  message: string;
}

export interface PackValidation {
  valid: boolean;
  kind: PackKind;
  problems: PackFinding[];
  warnings: PackFinding[];
  entries: number;
  reviewed: number;
}

/** What the page reads to show the organization's texts: the published version its context names. */
export interface PackTexts {
  locale: LocaleTag;
  version: number;
  hash: string;
  entries: Record<string, { source: string; text: string }>;
}

export interface CatalogList {
  mode: CatalogMode;
  /** The interface languages, with what the release has of each and the organization's current pack, if any. */
  languages: { locale: LocaleTag; bundled: TranslationState; pack?: LanguagePackVersion }[];
}

export interface PackPublished {
  locale: LocaleTag;
  version: number;
  hash: string;
  restores?: number;
}

/** The revision of the texts a context resolved with: the release's alone, or an organization's pack on top. */
export const BUNDLED_CATALOG = "bundled";
export const packRevision = (pack: Pick<LanguagePackVersion, "locale" | "version" | "hash">) => `pack:${pack.locale}:${pack.version}:${pack.hash.slice(0, 16)}`;
/** The pack a `catalogRevision` names, or nothing for the release's own texts. */
export function revisionPack(revision: string): { locale: LocaleTag; version: number } | undefined {
  const match = /^pack:([A-Za-z0-9-]+):(\d+):[0-9a-f]+$/.exec(revision);
  return match ? { locale: match[1], version: Number(match[2]) } : undefined;
}

/** A message id: a namespace, then words joined by dots (`drive.file.trash.confirm`). */
export const MESSAGE_ID = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)+$/;
export const PACK_LIMITS = { entries: 20000, text: 4096, id: 200 } as const;

const messageId = { type: "string", minLength: 3, maxLength: PACK_LIMITS.id, pattern: MESSAGE_ID.source, examples: ["drive.moveToTrash"] };
const message = { type: "string", maxLength: PACK_LIMITS.text };
const entry: JsonSchema = {
  type: "object", additionalProperties: false, required: ["source", "text", "reviewed"],
  properties: {
    source: { ...message, description: "The English source the text was translated from." },
    text: { ...message, description: "The text in the pack's language, in ICU MessageFormat." },
    reviewed: { type: "boolean", description: "Whether a person reviewed the text." },
  },
};
const entries: JsonSchema = {
  type: "object", maxProperties: PACK_LIMITS.entries, propertyNames: messageId, additionalProperties: entry,
  description: "The texts by message id.",
};
const glossary = { type: "string", minLength: 1, maxLength: 128, description: "The id of a glossary of the organization, from English to the pack's language." };
const version = { type: "integer", minimum: 1 };
const versionSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["locale", "version", "kind", "hash", "entries", "reviewed", "publishedBy", "publishedAt"],
  properties: {
    locale: localeTagSchema, version, kind: { type: "string", enum: ["override", "managed"] }, hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
    entries: { type: "integer", minimum: 0 }, reviewed: { type: "integer", minimum: 0 }, glossary, restores: version,
    publishedBy: { type: "string" }, publishedAt: instantSchema,
  },
};
const finding: JsonSchema = {
  type: "object", additionalProperties: false, required: ["code", "message"],
  properties: {
    id: { type: "string" }, message: { type: "string" },
    code: { type: "string", enum: ["locale", "mode", "id", "syntax", "arguments", "markup", "empty", "glossary"] },
  },
};
const draft = { locale: localeTagSchema, entries, glossary };
const admin = {
  module: "localization", version: 1, execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut,
  administrative: true, openWorld: false,
} as const;
const adminQuery = { ...admin, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const adminCommand = { ...admin, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;

export const catalogCapabilities = {
  list: {
    ...adminQuery, id: "localization.catalog.list", acts: [{ act: "read", resource: "localization.catalog" }],
    description: "Lists the interface languages for the calling administrator's organization: whether the release translates each completely, partly or not yet, how the deployment provides language packs, and the organization's current published pack of each language with its version.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["mode", "languages"],
      properties: {
        mode: { type: "string", enum: [...catalogModes] },
        languages: { type: "array", items: {
          type: "object", additionalProperties: false, required: ["locale", "bundled"],
          properties: { locale: localeTagSchema, bundled: { type: "string", enum: ["complete", "partial", "fallback"] }, pack: versionSchema },
        } },
      },
    },
  },
  get: {
    ...adminQuery, id: "localization.catalog.get", acts: [{ act: "read", resource: "localization.catalog" }],
    description: "Reads the organization's language pack of one language: its current version, or the version asked for, with its texts by message id and every published version of the pack, newest first. Answers not_found when the organization has published none.",
    input: { type: "object", additionalProperties: false, required: ["locale"], properties: { locale: localeTagSchema, version } },
    output: {
      type: "object", additionalProperties: false, required: ["current", "entries", "history"],
      properties: { current: versionSchema, entries, history: { type: "array", items: versionSchema } },
    },
  },
  validate: {
    ...adminQuery, id: "localization.catalog.validate", acts: [{ act: "read", resource: "localization.catalog" }],
    description: "Checks a language pack without publishing it, as publishing would: the language and the deployment's mode, each message id, ICU syntax, arguments equal to the source's, no markup, and the glossary's terms. Problems refuse a pack; warnings, such as a glossary term not used, do not.",
    input: { type: "object", additionalProperties: false, required: ["locale", "entries"], properties: draft },
    output: {
      type: "object", additionalProperties: false, required: ["valid", "kind", "problems", "warnings", "entries", "reviewed"],
      properties: {
        valid: { type: "boolean" }, kind: { type: "string", enum: ["override", "managed"] }, problems: { type: "array", items: finding },
        warnings: { type: "array", items: finding }, entries: { type: "integer" }, reviewed: { type: "integer" },
      },
    },
  },
  publish: {
    ...adminCommand, id: "localization.catalog.publish",
    acts: [{ act: "publish", resource: "localization.catalog", reaches: ["people"], undo: "localization.catalog.rollback" }],
    description: "Publishes a new version of the organization's language pack for one language, replacing the version named by expectedVersion (zero for the first). Its texts show to the organization's members at once, before the release's own. A pack with problems is refused with them; an older expectedVersion is refused as a conflict. Publishes localization.catalog.published.",
    input: {
      type: "object", additionalProperties: false, required: ["locale", "entries", "expectedVersion"],
      properties: { ...draft, expectedVersion: { type: "integer", minimum: 0 } },
    },
    output: versionSchema,
  },
  rollback: {
    ...adminCommand, id: "localization.catalog.rollback",
    acts: [{ act: "restore", resource: "localization.catalog", reaches: ["people"] }],
    description: "Publishes the texts of an earlier version of the organization's language pack again, as a new version that records which one it restores. expectedVersion names the current version; an older one is refused as a conflict. Publishes localization.catalog.published.",
    input: {
      type: "object", additionalProperties: false, required: ["locale", "version", "expectedVersion"],
      properties: { locale: localeTagSchema, version: { ...version, description: "The earlier version whose texts to publish again." }, expectedVersion: version },
    },
    output: versionSchema,
  },
  texts: {
    id: "localization.catalog.texts", version: 1, module: "localization", kind: "query", effect: "none", idempotent: true, execution: "inline",
    acts: [{ act: "read", resource: "localization.catalog" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] }, openWorld: false,
    leftOut: { automation: "These are the texts the page shows in the organization's language; a flow draws no page and has nothing to show them in." },
    description: "Reads the texts the caller's organization published for one interface language, the version their localization context names in catalogRevision, by message id with the English source each was written for. Any member may read them; they are what the page shows.",
    input: { type: "object", additionalProperties: false, required: ["locale", "version"], properties: { locale: localeTagSchema, version } },
    output: {
      type: "object", additionalProperties: false, required: ["locale", "version", "hash", "entries"],
      properties: {
        locale: localeTagSchema, version, hash: { type: "string" },
        entries: { type: "object", additionalProperties: {
          type: "object", additionalProperties: false, required: ["source", "text"], properties: { source: message, text: message },
        } },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const catalogPublished = {
  type: "localization.catalog.published", version: 1,
  description: "An organization published a version of its language pack for one interface language, or published an earlier version's texts again. Pages showing that language load the new version.",
  data: {
    type: "object", additionalProperties: false, required: ["locale", "version", "hash"],
    properties: { locale: localeTagSchema, version, hash: { type: "string" }, restores: version },
  },
} satisfies EventDefinition;
