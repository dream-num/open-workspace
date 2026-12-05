import { DocumentFlavor, getDocsEmptySnapshot, LocaleType, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { getSlidesEmptySnapshot, SlideBackgroundTypeEnum, type ISlideData } from "@univerjs-pro/slides";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  BRANDING_FONTS, HEX_COLOR_PATTERN, officeBrandingEvents, SLIDE_THEMES,
  type BrandingDefaultsSettings, type BrandingFontChoice, type EffectiveBrandingDefaults, type SlideThemeChoice,
} from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { Events } from "@open-workspace/server-core/events";

/*
 * Default branded documents and themes (BP30; DOCM-003).
 * Stores organization branding defaults in the configuration service and applies them automatically
 * when creating new Docs, Smart Docs, Sheets and Slides — pulling from Account › Brand (U4) when
 * `office.branding.useOrgBrand` is enabled and no Office-specific override is set.
 */

export const BRANDING_KEYS = {
  enabled: "office.branding.enabled",
  useOrgBrand: "office.branding.useOrgBrand",
  fontFamily: "office.branding.fontFamily",
  accentColor: "office.branding.accentColor",
  headerText: "office.branding.headerText",
  slideTheme: "office.branding.slideTheme",
  sheetHeaderStyle: "office.branding.sheetHeaderStyle",
} as const;

const DEFAULT_ACCENT = "#1a73e8";
const DEFAULT_FONT = "Arial";

const ORG_BRAND_FONT_MAP: Record<string, string> = {
  default: "Arial",
  sans: "DM Sans",
  serif: "Georgia",
  mono: "Courier New",
};

function normalizeAccentColor(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "inherit") return "inherit";
  if (!HEX_COLOR_PATTERN.test(text)) {
    throw new WorkspaceError("invalid_input", 'office.branding.accentColor must be "inherit" or a #rrggbb hex color.');
  }
  return text.toLowerCase();
}

const HEADER_CONTROL_CHARS = /[\r\n\u0000-\u001f\u007f]+/g;

function sanitizeHeaderText(raw: string): string {
  return raw.replace(HEADER_CONTROL_CHARS, " ").trim();
}

function normalizeHeaderText(raw: unknown): string {
  if (typeof raw !== "string") throw new WorkspaceError("invalid_input", "office.branding.headerText must be text.");
  const sanitized = sanitizeHeaderText(raw);
  if (!sanitized) return "none";
  if (sanitized.length > 120) throw new WorkspaceError("invalid_input", "office.branding.headerText is at most 120 characters.");
  return sanitized;
}

export const brandingSettings: ServerConfigDefinition[] = [
  {
    key: BRANDING_KEYS.enabled, version: 1, type: "boolean", label: "Apply branded document defaults",
    description: "Automatically apply organization font, accent color, header text and slide theme to newly created Docs, Smart Docs, Sheets and Slides.",
    default: false, scopes: ["organization"], effect: "live",
  },
  {
    key: BRANDING_KEYS.useOrgBrand, version: 1, type: "boolean", label: "Inherit organization brand",
    description: "Pull default font, accent color and document header text from Account › Brand when Office-specific values are set to inherit.",
    default: true, scopes: ["organization"], effect: "live",
  },
  {
    key: BRANDING_KEYS.fontFamily, version: 1, type: "enum", options: [...BRANDING_FONTS], label: "Default document font",
    description: "Default font family applied to newly created Docs, Sheets and Slides. Choose inherit to follow Account › Brand.",
    default: "inherit", scopes: ["organization"], effect: "live",
  },
  {
    key: BRANDING_KEYS.accentColor, version: 1, type: "string", label: "Default document accent color",
    description: "Primary accent color (#rrggbb) for document headers, spreadsheet headers/tabs and slide themes, or inherit to follow Account › Brand.",
    default: "inherit", scopes: ["organization"], effect: "live", normalize: normalizeAccentColor,
  },
  {
    key: BRANDING_KEYS.headerText, version: 1, type: "string", label: "Default document header text",
    description: "Default header text added to newly created paged documents and slides. Use inherit to pull the organization Brand name, or none to omit.",
    default: "inherit", scopes: ["organization"], effect: "live", normalize: normalizeHeaderText,
  },
  {
    key: BRANDING_KEYS.slideTheme, version: 1, type: "enum", options: [...SLIDE_THEMES], label: "Default slide theme",
    description: "Default slide background theme applied to newly created presentations: light, tinted or dark.",
    default: "light", scopes: ["organization"], effect: "live",
  },
  {
    key: BRANDING_KEYS.sheetHeaderStyle, version: 1, type: "boolean", label: "Style spreadsheet header rows",
    description: "Apply the organization accent color and brand font to row 1 header cells and worksheet tabs in newly created Sheets.",
    default: true, scopes: ["organization"], effect: "live",
  },
];

/** Blends a #rrggbb color 88% toward white for a clean Material tinted slide background. */
export function tintHex(hex: string): string {
  const clean = HEX_COLOR_PATTERN.test(hex) ? hex.slice(1) : "1a73e8";
  const r = Math.round(parseInt(clean.slice(0, 2), 16) * 0.12 + 255 * 0.88);
  const g = Math.round(parseInt(clean.slice(2, 4), 16) * 0.12 + 255 * 0.88);
  const b = Math.round(parseInt(clean.slice(4, 6), 16) * 0.12 + 255 * 0.88);
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export async function readBrandingDefaults(
  configuration: ConfigurationService | undefined,
  workspace: string,
): Promise<BrandingDefaultsSettings> {
  const at = { organization: workspace };
  const readVal = async <T>(key: string, fallback: T): Promise<T> => {
    if (!configuration?.definition(key)) return fallback;
    const value = await configuration.value(key, at);
    return (value === undefined ? fallback : value) as T;
  };
  const readVersion = async (key: string): Promise<number> => {
    if (!configuration?.definition(key)) return 0;
    return (await configuration.stored(key, "organization", at)).version;
  };
  const [
    enabled, useOrgBrand, fontFamily, accentColor, headerText, slideTheme, sheetHeaderStyle,
    orgName, orgColor, orgFont,
    vEnabled, vUseOrg, vFont, vAccent, vHeader, vSlide, vSheet,
  ] = await Promise.all([
    readVal<boolean>(BRANDING_KEYS.enabled, false),
    readVal<boolean>(BRANDING_KEYS.useOrgBrand, true),
    readVal<BrandingFontChoice>(BRANDING_KEYS.fontFamily, "inherit"),
    readVal<string>(BRANDING_KEYS.accentColor, "inherit"),
    readVal<string>(BRANDING_KEYS.headerText, "inherit"),
    readVal<SlideThemeChoice>(BRANDING_KEYS.slideTheme, "light"),
    readVal<boolean>(BRANDING_KEYS.sheetHeaderStyle, true),
    readVal<string | undefined>("workspace.brand.name", undefined),
    readVal<string | undefined>("workspace.brand.color", undefined),
    readVal<string | undefined>("workspace.brand.font", undefined),
    readVersion(BRANDING_KEYS.enabled),
    readVersion(BRANDING_KEYS.useOrgBrand),
    readVersion(BRANDING_KEYS.fontFamily),
    readVersion(BRANDING_KEYS.accentColor),
    readVersion(BRANDING_KEYS.headerText),
    readVersion(BRANDING_KEYS.slideTheme),
    readVersion(BRANDING_KEYS.sheetHeaderStyle),
  ]);

  const effectiveFont = fontFamily !== "inherit"
    ? fontFamily
    : (useOrgBrand && orgFont && ORG_BRAND_FONT_MAP[orgFont]) || DEFAULT_FONT;
  const effectiveAccent = accentColor !== "inherit" && HEX_COLOR_PATTERN.test(accentColor)
    ? accentColor.toLowerCase()
    : (useOrgBrand && orgColor && HEX_COLOR_PATTERN.test(orgColor) ? orgColor.toLowerCase() : DEFAULT_ACCENT);
  const rawHeader = headerText === "none"
    ? ""
    : headerText !== "inherit"
      ? headerText
      : (useOrgBrand && typeof orgName === "string" ? orgName : "");
  const effectiveHeader = sanitizeHeaderText(rawHeader) || null;

  const effective: EffectiveBrandingDefaults = {
    enabled,
    fontFamily: effectiveFont,
    accentColor: effectiveAccent,
    headerText: effectiveHeader,
    slideTheme,
    sheetHeaderStyle,
  };

  return {
    enabled, useOrgBrand, fontFamily, accentColor, headerText, slideTheme, sheetHeaderStyle,
    effective,
    versions: {
      enabled: vEnabled, useOrgBrand: vUseOrg, fontFamily: vFont, accentColor: vAccent,
      headerText: vHeader, slideTheme: vSlide, sheetHeaderStyle: vSheet,
    },
  };
}

/** Applies effective organization branding defaults onto a Univer Doc / Smart Doc snapshot. */
export function applyBrandingToDocSnapshot(
  snapshot: IDocumentData,
  effective: EffectiveBrandingDefaults,
  isSmartDoc: boolean,
): IDocumentData {
  if (!effective.enabled) return snapshot;
  const next: IDocumentData = structuredClone(snapshot);
  next.documentStyle = {
    ...next.documentStyle,
    textStyle: {
      ...next.documentStyle?.textStyle,
      ff: effective.fontFamily,
    },
    latinFontScheme: {
      major: effective.fontFamily,
      minor: effective.fontFamily,
    },
  };
  if (effective.headerText) next.company = effective.headerText;
  next.customProperties = {
    ...next.customProperties,
    brandFont: { type: "string", value: effective.fontFamily },
    brandAccentColor: { type: "string", value: effective.accentColor },
    ...(effective.headerText ? { brandHeaderText: { type: "string", value: effective.headerText } } : {}),
  };
  if (!isSmartDoc && effective.headerText) {
    const text = sanitizeHeaderText(effective.headerText);
    if (text) {
      const headerId = "brand-header";
      next.documentStyle.defaultHeaderId = headerId;
      next.headers = {
        ...next.headers,
        [headerId]: {
          headerId,
          body: {
            dataStream: `${text}\r\n`,
            textRuns: [{ st: 0, ed: text.length, ts: { ff: effective.fontFamily, fs: 10, cl: { rgb: effective.accentColor } } }],
            paragraphs: [{ paragraphId: "brand-header-p1", startIndex: text.length, paragraphStyle: {} }],
            sectionBreaks: [{ sectionId: "brand-header-s1", startIndex: text.length + 1 }],
          },
        },
      };
    }
  }
  return next;
}

/** Applies effective organization branding defaults onto a Univer Sheet workbook snapshot. */
export function applyBrandingToWorkbookSnapshot(
  snapshot: IWorkbookData,
  effective: EffectiveBrandingDefaults,
): IWorkbookData {
  if (!effective.enabled) return snapshot;
  const next: IWorkbookData = structuredClone(snapshot);
  const existingDefault = typeof next.defaultStyle === "object" && next.defaultStyle !== null ? next.defaultStyle : {};
  next.defaultStyle = { ...existingDefault, ff: effective.fontFamily };
  next.styles = {
    ...next.styles,
    "brand-header": {
      bg: { rgb: effective.accentColor },
      cl: { rgb: "#ffffff" },
      bl: 1,
      ff: effective.fontFamily,
    },
  };
  const firstSheetId = next.sheetOrder?.[0];
  const firstSheet = firstSheetId ? next.sheets?.[firstSheetId] : undefined;
  if (firstSheet) {
    firstSheet.tabColor = effective.accentColor;
    if (effective.sheetHeaderStyle && firstSheet.cellData?.[0]) {
      for (const colKey of Object.keys(firstSheet.cellData[0])) {
        const cell = firstSheet.cellData[0][Number(colKey)];
        if (cell) cell.s = "brand-header";
      }
    }
  }
  return next;
}

/** Applies effective organization branding defaults onto a Univer Slides presentation snapshot. */
export function applyBrandingToSlideSnapshot(
  snapshot: ISlideData,
  effective: EffectiveBrandingDefaults,
): ISlideData {
  if (!effective.enabled) return snapshot;
  const next: ISlideData = structuredClone(snapshot);
  const bgColor = effective.slideTheme === "dark"
    ? "#1f2937"
    : effective.slideTheme === "tinted"
      ? tintHex(effective.accentColor)
      : "#ffffff";
  const textColor = effective.slideTheme === "dark" ? "#ffffff" : "#202124";
  next.theme = {
    ...next.theme,
    id: "org-brand",
    name: effective.headerText ?? "Organization Brand",
    colorScheme: {
      ...next.theme?.colorScheme,
      dk1: textColor,
      lt1: bgColor,
      acc1: effective.accentColor,
    },
    fontScheme: {
      heading: effective.fontFamily,
      body: effective.fontFamily,
    },
  };
  for (const slideId of Object.keys(next.slides ?? {})) {
    const page = next.slides[slideId];
    if (!page) continue;
    page.background = { type: SlideBackgroundTypeEnum.Solid, color: bgColor };
    if (effective.headerText) {
      page.headerFooter = {
        ...page.headerFooter,
        header: { enabled: true, text: effective.headerText },
      };
    }
  }
  return next;
}

/** Builds a blank Univer snapshot with organization branding applied when enabled. */
export function brandedBlankSnapshot(
  kind: string,
  id: string,
  name: string,
  effective: EffectiveBrandingDefaults,
): unknown | undefined {
  if (!effective.enabled) return undefined;
  if (kind === "doc" || kind === "smartdoc") {
    const flavor = kind === "smartdoc" ? DocumentFlavor.MODERN : DocumentFlavor.TRADITIONAL;
    const base = { ...getDocsEmptySnapshot(id, LocaleType.EN_US, name, flavor), id, title: name };
    return applyBrandingToDocSnapshot(base, effective, kind === "smartdoc");
  }
  if (kind === "sheet") {
    const base: IWorkbookData = {
      id, rev: 1, name, appVersion: "", locale: LocaleType.EN_US, sheetOrder: ["sheet-1"], styles: {}, resources: [],
      sheets: { "sheet-1": { id: "sheet-1", name: "Sheet1", rowCount: 1000, columnCount: 26, cellData: {} } },
    };
    return applyBrandingToWorkbookSnapshot(base, effective);
  }
  if (kind === "slide") {
    const base = getSlidesEmptySnapshot(id, LocaleType.EN_US, name);
    return applyBrandingToSlideSnapshot(base, effective);
  }
  return undefined;
}

const defaultsSchema: JsonSchema = {
  type: "object",
  required: ["enabled", "useOrgBrand", "fontFamily", "accentColor", "headerText", "slideTheme", "sheetHeaderStyle", "effective", "versions"],
  properties: {
    enabled: { type: "boolean" },
    useOrgBrand: { type: "boolean" },
    fontFamily: { enum: [...BRANDING_FONTS] },
    accentColor: { type: "string" },
    headerText: { type: "string" },
    slideTheme: { enum: [...SLIDE_THEMES] },
    sheetHeaderStyle: { type: "boolean" },
    effective: {
      type: "object",
      required: ["enabled", "fontFamily", "accentColor", "headerText", "slideTheme", "sheetHeaderStyle"],
      properties: {
        enabled: { type: "boolean" },
        fontFamily: { type: "string" },
        accentColor: { type: "string" },
        headerText: { type: ["string", "null"] },
        slideTheme: { enum: [...SLIDE_THEMES] },
        sheetHeaderStyle: { type: "boolean" },
      },
    },
    versions: { type: "object", additionalProperties: { type: "integer" } },
  },
};

export function brandingCapabilities(options: {
  configuration?: ConfigurationService;
  events?: Events;
}): Capability[] {
  const { configuration, events } = options;
  const base = { version: 1, module: "office", execution: "inline", openWorld: false } as const;

  const getDef: CapabilityDefinition = {
    ...base,
    id: "office.branding.defaults.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    channels: ["http", "mcp", "cli", "automation"],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "office.branding" }],
    description: "Reads the organization's default branded document settings and resolved effective defaults (font family, accent color, header text, slide theme and spreadsheet header style) applied automatically to newly created Docs, Sheets and Slides.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: defaultsSchema,
  };

  const setDef: CapabilityDefinition = {
    ...base,
    id: "office.branding.defaults.set",
    kind: "command",
    effect: "write",
    idempotent: true,
    channels: ["http", "cli"],
    leftOut: administrationLeftOut,
    administrative: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "office.branding" }],
    description: "Updates the organization's default branded document settings and themes (enabled switch, org Brand inheritance, font family, accent color, header text, slide theme and spreadsheet header style). For organization owners and administrators. Publishes office.branding.defaults.changed.",
    input: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        enabled: { type: "boolean", description: "Turn automatic branding defaults on or off for newly created Office documents." },
        useOrgBrand: { type: "boolean", description: "Inherit font, accent color and header text from Account › Brand when set to inherit." },
        fontFamily: { enum: [...BRANDING_FONTS], description: "Default font family, or inherit." },
        accentColor: { type: "string", description: "Default accent color (#rrggbb) or inherit." },
        headerText: { type: "string", maxLength: 120, description: "Default document header text, inherit or none." },
        slideTheme: { enum: [...SLIDE_THEMES], description: "Default slide theme: light, tinted or dark." },
        sheetHeaderStyle: { type: "boolean", description: "Style row 1 header cells and worksheet tab color in new Sheets." },
      },
    },
    output: defaultsSchema,
  };

  return [
    {
      definition: getDef,
      run: (_input: Record<string, never>, context: ExecutionContext) => readBrandingDefaults(configuration, context.workspace),
    } as Capability,
    {
      definition: setDef,
      run: async (input: Partial<Pick<BrandingDefaultsSettings, "enabled" | "useOrgBrand" | "fontFamily" | "accentColor" | "headerText" | "slideTheme" | "sheetHeaderStyle">>, context: ExecutionContext) => {
        if (!administers(context.role)) {
          throw new WorkspaceError("forbidden", "Only organization administrators can change default branded document settings.");
        }
        if (!configuration) throw new WorkspaceError("not_configured", "Configuration service is unavailable.");
        const current = await readBrandingDefaults(configuration, context.workspace);
        const at = { organization: context.workspace };
        const fields: string[] = [];
        const requests: { key: string; value: unknown; expectedVersion: number; actor: string }[] = [];
        const queue = (field: keyof typeof BRANDING_KEYS, value: unknown) => {
          if (value === undefined) return;
          fields.push(field);
          requests.push({
            key: BRANDING_KEYS[field],
            value,
            expectedVersion: current.versions[field] ?? 0,
            actor: context.actor.id,
          });
        };
        queue("enabled", input.enabled);
        queue("useOrgBrand", input.useOrgBrand);
        queue("fontFamily", input.fontFamily);
        queue("accentColor", input.accentColor);
        queue("headerText", input.headerText !== undefined ? (sanitizeHeaderText(input.headerText) || "none") : undefined);
        queue("slideTheme", input.slideTheme);
        queue("sheetHeaderStyle", input.sheetHeaderStyle);
        if (!requests.length) throw new WorkspaceError("invalid_input", "Provide at least one branding setting to update.");
        await configuration.changeMany("organization", at, requests, context);
        const updated = await readBrandingDefaults(configuration, context.workspace);
        await events?.publish(context, officeBrandingEvents.changed.type, { enabled: updated.enabled, fields }, { subject: context.workspace });
        return updated;
      },
    } as Capability,
  ];
}
