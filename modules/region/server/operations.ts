import type { SettingTranslation } from "@open-workspace/core/configuration";
import { interfaceLanguages } from "@open-workspace/core/localization";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Residency } from "./policy.ts";
import { policyKeys } from "./policy.ts";
import type { RegionRepository } from "./repository.ts";

/*
 * The operations view (GLB-059, GLB-060): what this server runs on and what it cannot do, in one answer. It says
 * which shortcomings only change how something looks, such as a language shown in its fallback or a font that is
 * not managed, and which stop work, such as a residency check that cannot be made or time zones that cannot be
 * trusted. Nothing here reads content, and no secret is part of it.
 *
 * Which message catalogs are loaded and which messages a language lacks is the page's to say: the catalogs are the
 * client's (platform/client-core/src/i18n), and Admin's operations page counts them there.
 */

/** What the time service says of the runtime's zones, when the server has one (platform/intl). */
export interface ZoneReport { tzdb: string; zones: number; failed: string[]; ok: boolean; authoritative: boolean }

export interface OperationsCheck {
  id: string;
  state: "ok" | "degraded" | "failed";
  /** What the shortcoming touches: how something is shown, or whether work may go on. */
  affects: "display" | "business";
  message: string;
}

export interface OperationsReport {
  region: { id: string; registered: boolean; moves: boolean };
  runtime: { node: string; icu?: string; unicode?: string; cldr?: string; tzdb: string; fullIcu: boolean };
  timeZones: ZoneReport;
  languages: { tag: string; name: string; texts: string; formats: boolean }[];
  fonts: { managed: boolean; families: string[] };
  providers: { module: string; id: string; name: string; kind: string; region?: string; stores: boolean; processes: boolean; private: boolean; allowed: boolean }[];
  pending: { key: string; label: string; translations?: Record<string, SettingTranslation> }[];
  checks: OperationsCheck[];
}

/** Whether the runtime formats a language itself, instead of falling back to another: what full ICU gives. */
const formats = (tag: string) => {
  try { return Intl.DateTimeFormat.supportedLocalesOf([tag]).length === 1 && Intl.NumberFormat.supportedLocalesOf([tag]).length === 1; } catch { return false; }
};

export function createOperations(options: {
  repository: RegionRepository;
  configuration: ConfigurationService;
  residency: Residency;
  home: string;
  /** Whether something carries data to another region here. */
  moves: boolean;
  zones?(): ZoneReport;
}) {
  const { repository, configuration, residency, home } = options;
  return async function report(workspace: string): Promise<OperationsReport> {
    const checks: OperationsCheck[] = [];
    const versions = process.versions as Record<string, string | undefined>;
    const languages = interfaceLanguages.map(({ tag, name, state }) => ({ tag, name, texts: state, formats: formats(tag) }));
    const fullIcu = languages.every((language) => language.formats);
    checks.push(fullIcu
      ? { id: "icu", state: "ok", affects: "display", message: `The runtime formats all ${languages.length} interface languages itself (ICU ${versions.icu ?? "unknown"}).` }
      : { id: "icu", state: "degraded", affects: "display", message: `The runtime does not format ${languages.filter((language) => !language.formats).map((language) => language.tag).join(", ")} itself: numbers and dates in them are shown in a fallback's form. Run Node.js with full ICU.` });

    let timeZones: ZoneReport;
    try {
      timeZones = options.zones?.() ?? { tzdb: versions.tz ?? "unknown", zones: Intl.supportedValuesOf("timeZone").length, failed: [], ok: true, authoritative: Boolean(versions.tz) };
    } catch (error) {
      timeZones = { tzdb: "unknown", zones: 0, failed: [error instanceof Error ? error.message : String(error)], ok: false, authoritative: false };
    }
    checks.push(timeZones.authoritative
      ? { id: "timeZones", state: "ok", affects: "business", message: `Time zones are release ${timeZones.tzdb} of the IANA database, with ${timeZones.zones} zones.` }
      : { id: "timeZones", state: "failed", affects: "business", message: timeZones.ok ? "The release of the time zone database is not known here, so schedules are not planned by it." : `Time zones cannot be trusted here (${timeZones.failed.join(", ")}): schedules and deadlines that depend on them stop.` });

    const fallback = languages.filter((language) => language.texts === "fallback");
    checks.push(fallback.length
      ? { id: "languages", state: "degraded", affects: "display", message: `${fallback.length} of ${languages.length} interface languages have no texts of their own yet and are shown in their fallback language.` }
      : { id: "languages", state: "ok", affects: "display", message: "Every interface language has texts of its own." });
    checks.push({ id: "fonts", state: "degraded", affects: "display", message: "This server registers no font set: which fonts cover Chinese, Japanese, Korean and Arabic, and in which version, is not managed here yet." });

    // The residency check is asked the way an operation would ask it. Failing, it stops work; it never passes it.
    let registered = false;
    let providers: OperationsReport["providers"] = [];
    try {
      registered = Boolean(await repository.region(home));
      const policy = await residency.policyOf(workspace);
      const organizationRegion = await residency.regionOf(workspace);
      const declared = await residency.providers(workspace);
      providers = declared.flatMap(({ module, providers: list }) => list.map((provider) => {
        const within = (line: { limited: boolean; permitted: string[] }) => !line.limited || (provider.region !== undefined && (provider.region === organizationRegion || line.permitted.includes(provider.region)));
        return {
          module, id: provider.id, name: provider.name, kind: provider.kind, ...(provider.region ? { region: provider.region } : {}), stores: provider.stores, processes: provider.processes,
          private: provider.private ?? false, allowed: (!provider.stores || within(policy.store)) && (!provider.processes || within(policy.process)),
        };
      }));
      const silent = declared.filter((entry) => entry.failed);
      checks.push(silent.length
        ? { id: "providers", state: "failed", affects: "business", message: `${silent.map((entry) => entry.module).join(", ")} could not say where its providers keep and compute data: ${silent[0].failed}` }
        : { id: "providers", state: "ok", affects: "business", message: declared.length ? `${providers.length} ${providers.length === 1 ? "provider has" : "providers have"} declared where they keep and compute data.` : "No module has declared providers outside the workspace's own stores." });
      checks.push({ id: "residency", state: "ok", affects: "business", message: `The residency check answers. The policy is read from ${Object.values(policyKeys).join(", ")}.` });
    } catch (error) {
      checks.push({ id: "residency", state: "failed", affects: "business", message: `The residency check cannot be made, so work that stores, processes or sends an organization's data stops: ${error instanceof Error ? error.message : String(error)}` });
    }
    checks.push({ id: "moves", state: "ok", affects: "business", message: options.moves ? "Something carries data to another region here: organizations can be moved." : "This deployment runs one region. Nothing carries data to another, so a move can be planned and not started." });

    // What was changed and waits for the server to start again.
    const pending: OperationsReport["pending"] = [];
    for (const definition of configuration.definitions().filter((entry) => entry.effect === "restart")) {
      const setting = await configuration.resolve(definition.key).catch(() => undefined);
      if (setting?.pending) pending.push({ key: definition.key, label: definition.label, ...(definition.translations ? { translations: definition.translations } : {}) });
    }
    return {
      region: { id: home, registered, moves: options.moves },
      runtime: {
        node: process.version, ...(versions.icu ? { icu: versions.icu } : {}), ...(versions.unicode ? { unicode: versions.unicode } : {}), ...(versions.cldr ? { cldr: versions.cldr } : {}),
        tzdb: versions.tz ?? timeZones.tzdb, fullIcu,
      },
      timeZones, languages, fonts: { managed: false, families: [] }, providers, pending, checks,
    };
  };
}
