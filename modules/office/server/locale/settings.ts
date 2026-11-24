import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { productDefaults, type LocalizationContext } from "@open-workspace/core/localization";
import {
  UNDETERMINED_LANGUAGE, type DateSystem, type DocumentLocaleSettings, type DocumentLocaleUpdate, type EngineLimit, type SettingsOrigin,
} from "@open-workspace/core/office-locale";
import { callerOf, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { DocumentLocaleRecord, OfficeRepository } from "./repository.ts";

/*
 * A document's own locale (G6; GLB-035, GLB-036, GLB-006, GLB-042). The settings are fixed the first time anyone
 * reads them, from the context of the document's owner, who made it, and only `update` changes them afterwards:
 * with edit access, the version that was read, a new version and an event. Whoever reads them in whatever language
 * or zone reads the same values, and nothing here ever looks at the reader's settings once they are fixed.
 *
 * A workbook's date system is the workbook's own, as Univer keeps it in the snapshot and an XLSX import sets it;
 * it is reported, not stored twice, and not changed: changing it would move every date in the file (GLB-041).
 */

/** What the installed Univer release, 1.6.0, does not apply yet (decision 0009, design/globalization.md section 11). */
export const UNIVER_RELEASE = "1.6.0";
const awaited = "The Univer release that adds it, which the owner of the project confirmed will come (decision 0009).";
export const engineLimits: Record<EngineLimit["field"], EngineLimit> = {
  calculationTimeZone: {
    field: "calculationTimeZone", awaits: awaited,
    reason: `Univer ${UNIVER_RELEASE} works out NOW() and TODAY() in the time zone of the browser or the server process that calculates, not in the workbook's. The zone is kept from the start, so nothing has to move when Univer takes it.`,
  },
  calculationLocale: {
    field: "calculationLocale", awaits: awaited,
    reason: `Univer ${UNIVER_RELEASE} takes the language of formula functions from the editor's interface language, not from the workbook. The calculation locale is kept and shown; numbers, dates and formulas stay as they are stored whichever language reads them.`,
  },
  contentDirection: {
    field: "contentDirection", awaits: awaited,
    reason: `Univer ${UNIVER_RELEASE} lays the content of documents, sheets and slides out left to right; its direction setting turns its interface only.`,
  },
};
const calculating = new Set(["sheet", "base"]);
const limitsOf = (kind: string): EngineLimit[] =>
  [...calculating.has(kind) ? [engineLimits.calculationTimeZone, engineLimits.calculationLocale] : [], engineLimits.contentDirection];

/** A well-formed tag in its canonical form, or `und`; anything else is refused with the field. */
export function languageTag(value: string, field: string): string {
  if (value.trim() === UNDETERMINED_LANGUAGE) return UNDETERMINED_LANGUAGE;
  try {
    const [tag] = Intl.getCanonicalLocales(value.trim());
    if (tag) return tag;
  } catch { /* refused below */ }
  throw new WorkspaceError("invalid_input", `${field} "${value}" is not a BCP 47 language tag such as en-US, or und for an undetermined language.`, { detail: { fields: [field] } });
}

export interface DocumentLocalesOptions {
  repository: OfficeRepository;
  documents: Documents;
  /** Where the newest content of a document is read, for a workbook's date system. */
  snapshots: Pick<Documents, "read">;
  localization?: LocalizationService;
  events?: Events;
  now?: () => number;
}

export const localeChanged = "office.document.locale.changed";

export function documentLocales(options: DocumentLocalesOptions) {
  const { repository, documents, snapshots, localization } = options;
  const now = options.now ?? Date.now;

  /** The context the settings are fixed from: the owner's, else the caller's, else the product's. */
  async function originOf(caller: Caller, file: WorkspaceFile): Promise<{ context: Pick<LocalizationContext, "uiLocale" | "formatLocale" | "timeZone">; origin: SettingsOrigin }> {
    const owner = (await documents.entry(caller.workspace, file.id))?.accessOwner;
    if (owner && localization) {
      const resolved = await localization.resolve({ workspace: caller.workspace, user: owner }).catch(() => undefined);
      if (resolved) return { context: resolved, origin: "owner" };
    }
    if (caller.context?.localization) return { context: caller.context.localization, origin: "caller" };
    return { context: productDefaults, origin: "product" };
  }

  async function fixed(caller: Caller, file: WorkspaceFile): Promise<DocumentLocaleRecord> {
    const kept = await repository.locale(caller.workspace, file.id);
    if (kept) return kept;
    const { context, origin } = await originOf(caller, file);
    const at = now();
    return repository.fixLocale({
      workspace: caller.workspace, file: file.id, contentLanguage: context.uiLocale, calculationLocale: context.formatLocale,
      calculationTimeZone: context.timeZone, origin, version: 1,
      createdAt: at, createdBy: caller.user, updatedAt: at, updatedBy: caller.user,
    });
  }

  async function dateSystemOf(caller: Caller, file: WorkspaceFile): Promise<DateSystem | null> {
    if (file.kind !== "sheet") return null;
    const { snapshot } = await snapshots.read(caller, file.id);
    return (snapshot as { dateSystem?: string } | undefined)?.dateSystem === "date1904" ? "1904" : "1900";
  }

  const viewOf = (record: DocumentLocaleRecord, file: WorkspaceFile, dateSystem: DateSystem | null): DocumentLocaleSettings => ({
    id: file.id, kind: file.kind, contentLanguage: record.contentLanguage, calculationLocale: record.calculationLocale,
    calculationTimeZone: record.calculationTimeZone, dateSystem, version: record.version, origin: record.origin,
    updatedAt: record.updatedAt, updatedBy: record.updatedBy, ...(record.imported ? { imported: record.imported } : {}),
    engine: limitsOf(file.kind),
  });

  return {
    /** The settings of a file the caller may read, fixed now when nobody read them before. */
    async read(caller: Caller, file: WorkspaceFile): Promise<DocumentLocaleSettings> {
      return viewOf(await fixed(caller, file), file, await dateSystemOf(caller, file));
    },
    /** The settings as kept, fixed when they were not: for what only needs the values, such as an export. */
    async values(caller: Caller, file: WorkspaceFile) {
      return { ...await fixed(caller, file), dateSystem: await dateSystemOf(caller, file) };
    },
    async update(context: ExecutionContext, file: WorkspaceFile, input: DocumentLocaleUpdate): Promise<DocumentLocaleSettings> {
      const caller = callerOf(context);
      if (!await documents.allowed(caller, file.id, "edit")) throw new WorkspaceError("forbidden", `Changing the settings of ${file.name} needs edit access to it.`);
      const current = await fixed(caller, file);
      const next: DocumentLocaleRecord = { ...current };
      const changed: string[] = [];
      if (input.contentLanguage !== undefined) {
        const tag = languageTag(input.contentLanguage, "contentLanguage");
        if (tag !== current.contentLanguage) { next.contentLanguage = tag; changed.push("contentLanguage"); }
      }
      if (input.calculationLocale !== undefined) {
        const tag = languageTag(input.calculationLocale, "calculationLocale");
        if (tag === UNDETERMINED_LANGUAGE || !Intl.NumberFormat.supportedLocalesOf([tag]).length) {
          throw new WorkspaceError("invalid_input", `calculationLocale "${input.calculationLocale}" is not a region this server formats and parses.`, { detail: { fields: ["calculationLocale"] } });
        }
        if (tag !== current.calculationLocale) { next.calculationLocale = tag; changed.push("calculationLocale"); }
      }
      // The zone is kept from the start but not changed while no engine applies it: a change would look done and do nothing.
      if (input.calculationTimeZone !== undefined && input.calculationTimeZone !== current.calculationTimeZone) {
        throw new WorkspaceError("unsupported", engineLimits.calculationTimeZone.reason, { detail: { fields: ["calculationTimeZone"] }, hint: engineLimits.calculationTimeZone.awaits });
      }
      const dateSystem = await dateSystemOf(caller, file);
      if (!changed.length) return viewOf(current, file, dateSystem);
      if (input.expectedVersion !== current.version) {
        throw new WorkspaceError("conflict", `The settings of ${file.name} changed since version ${input.expectedVersion}; they are at version ${current.version}.`, {
          detail: { fields: ["expectedVersion"], version: current.version }, hint: "Read them again with office.document.locale.get and decide on the newest values.", hintCapabilities: ["office.document.locale.get"],
        });
      }
      next.version = current.version + 1;
      next.updatedAt = now();
      next.updatedBy = caller.user;
      await repository.atomically(async (store) => {
        if (!await store.updateLocale(next, current.version)) {
          throw new WorkspaceError("conflict", `The settings of ${file.name} changed meanwhile. Read them again.`, { hintCapabilities: ["office.document.locale.get"] });
        }
        await options.events?.publish(context, localeChanged, { id: file.id, kind: file.kind, version: next.version, changed }, { subject: file.id });
      });
      return viewOf(next, file, dateSystem);
    },
  };
}

export type DocumentLocales = ReturnType<typeof documentLocales>;
