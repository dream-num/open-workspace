import { useEffect, useState } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { loadLocale, locales, missingMessages, pickLocalized, translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import type { SettingTranslation } from "@open-workspace/core/configuration";
import { FALLBACK_LANGUAGE } from "@open-workspace/core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./regions.css";

/*
 * Reporting › Operations (G9; GLB-059, GLB-060): what the server runs on and what it cannot do, for the
 * deployment's administrators. The server answers for itself (`region.operations.get`); which message catalogs are
 * loaded and which messages a language lacks is counted here, since the catalogs are the page's. Each check says
 * whether a shortcoming only changes what is shown or stops work, and the two are never drawn alike.
 */

interface Check { id: string; state: "ok" | "degraded" | "failed"; affects: "display" | "business"; message: string }
interface Report {
  region: { id: string; registered: boolean; moves: boolean };
  runtime: { node: string; icu?: string; unicode?: string; cldr?: string; tzdb: string; fullIcu: boolean };
  timeZones: { tzdb: string; zones: number; failed: string[]; ok: boolean; authoritative: boolean };
  languages: { tag: string; name: string; texts: string; formats: boolean }[];
  fonts: { managed: boolean; families: string[] };
  providers: { module: string; id: string; name: string; kind: string; region?: string; stores: boolean; processes: boolean; private: boolean; allowed: boolean }[];
  pending: { key: string; label: string; translations?: Record<string, SettingTranslation> }[];
  checks: Check[];
}
/** What a language's catalogs lack in this page, once they are loaded. */
interface Pack { tag: string; missing: { id: string }[] }

/** Reporting › Operations. */
export default function Operations() {
  const t = useT();
  const locale = useLocale();
  const [report, setReport] = useState<Report>();
  const [packs, setPacks] = useState<Pack[]>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    capability<Report>("region.operations.get").then(setReport, (error: unknown) => setFailure(errorText(error)));
    // Every language a person can choose: its catalogs are fetched as the page fetches them, and what they lack is counted.
    // The last language of every chain is the source of the texts: it lacks none by definition.
    void Promise.all(locales.map(async (tag) => {
      await loadLocale(tag).catch(() => undefined);
      return { tag, missing: tag === FALLBACK_LANGUAGE ? [] : missingMessages(tag) };
    })).then(setPacks);
  }, []);
  const pack = (tag: string) => packs?.find((entry) => entry.tag === tag);

  return <>
    <h1>{t("admin.operations.title")}</h1>
    <p className="ad-lead">{t("admin.operations.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!report && !failure && <LoadingBar label={t("admin.loading")}/>}
    {report && <>
      <section className="ad-section" aria-labelledby="op-checks">
        <h2 id="op-checks">{t("admin.operations.checks")}</h2>
        <div className="ad-scroll"><table className="ad-table ad-records rg-checks-table" aria-labelledby="op-checks">
          <thead><tr><th>{t("admin.operations.check")}</th><th>{t("admin.operations.state")}</th><th>{t("admin.operations.affects")}</th><th>{t("admin.operations.says")}</th></tr></thead>
          <tbody>{report.checks.map((check) => <tr key={check.id}>
            <td className="ad-record-title">{translateText(`admin.operations.check.${check.id}`, check.id)}</td>
            <td className="ad-record-status"><span className={`ad-status rg-${check.state}`}>{t(`admin.operations.state.${check.state}`)}</span></td>
            <td data-label={t("admin.operations.affects")}>{t(`admin.operations.affects.${check.affects}`)}</td>
            <td>{check.message}</td>
          </tr>)}</tbody>
        </table></div>
      </section>

      <section className="ad-section" aria-labelledby="op-runtime">
        <h2 id="op-runtime">{t("admin.operations.runtime")}</h2>
        <div className="ad-scroll"><table className="ad-table rg-facts" aria-labelledby="op-runtime">
          <tbody>
            <tr><th scope="row">{t("admin.operations.region")}</th><td><code className="ad-code">{report.region.id}</code></td></tr>
            <tr><th scope="row">Node.js</th><td>{report.runtime.node}</td></tr>
            <tr><th scope="row">ICU</th><td>{report.runtime.icu ?? t("admin.operations.unknown")}{!report.runtime.fullIcu && <span className="ad-status rg-degraded">{t("admin.operations.smallIcu")}</span>}</td></tr>
            {/* A proper name, the same in every language, as Node.js, ICU and CLDR beside it. */}
            <tr><th scope="row">{"Unicode"}</th><td>{report.runtime.unicode ?? t("admin.operations.unknown")}</td></tr>
            <tr><th scope="row">CLDR</th><td>{report.runtime.cldr ?? t("admin.operations.unknown")}</td></tr>
            <tr><th scope="row">{t("admin.operations.tzdb")}</th><td>{t("admin.operations.zones", { release: report.timeZones.tzdb, zones: report.timeZones.zones })}</td></tr>
            <tr><th scope="row">{t("admin.operations.fonts")}</th><td>{report.fonts.managed ? report.fonts.families.join(", ") : t("admin.operations.noFonts")}</td></tr>
          </tbody>
        </table></div>
      </section>

      <section className="ad-section" aria-labelledby="op-languages">
        <h2 id="op-languages">{t("admin.operations.languages")}</h2>
        <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="op-languages">
          <thead><tr><th>{t("admin.operations.language")}</th><th>{t("admin.operations.texts")}</th><th>{t("admin.operations.missing")}</th><th>{t("admin.operations.formats")}</th></tr></thead>
          <tbody>{report.languages.map((language) => {
            const own = pack(language.tag);
            return <tr key={language.tag}>
              <td className="ad-record-title">{language.name} <code className="ad-code">{language.tag}</code></td>
              <td><span className={`ad-status${language.texts === "fallback" ? " rg-degraded" : ""}`}>{language.texts === "fallback" ? t("admin.operations.fallback") : t("admin.operations.ownTexts")}</span></td>
              <td data-label={t("admin.operations.missing")}>{language.texts === "fallback" ? "" : !own ? <LoadingBar label={t("admin.loading")}/> : own.missing.length === 0 ? t("admin.operations.noneMissing") : <details>
                <summary>{t("admin.operations.missingCount", { count: own.missing.length })}</summary>
                <p className="rg-missing">{own.missing.slice(0, 50).map((entry) => <code key={entry.id} className="ad-code">{entry.id}</code>)}</p>
              </details>}</td>
              <td data-label={t("admin.operations.formats")}>{language.formats ? t("admin.operations.yes") : t("admin.operations.no")}</td>
            </tr>;
          })}</tbody>
        </table></div>
      </section>

      <section className="ad-section" aria-labelledby="op-providers">
        <h2 id="op-providers">{t("admin.operations.providers")}</h2>
        {report.providers.length === 0 ? <p className="ad-message">{t("admin.operations.noProviders")}</p> : <div className="ad-scroll"><table className="ad-table ad-records" aria-labelledby="op-providers">
          <thead><tr><th>{t("admin.operations.provider")}</th><th>{t("admin.operations.kind")}</th><th>{t("admin.operations.providerRegion")}</th><th>{t("admin.operations.does")}</th><th>{t("admin.operations.policy")}</th></tr></thead>
          <tbody>{report.providers.map((provider) => <tr key={provider.id}>
            <td className="ad-record-title">{provider.name} <code className="ad-code">{provider.id}</code></td>
            <td data-label={t("admin.operations.kind")}>{provider.kind}</td>
            <td data-label={t("admin.operations.providerRegion")}>{provider.region ? <code className="ad-code">{provider.region}</code> : t("admin.operations.notDeclared")}{provider.private && <span className="ad-status">{t("admin.operations.private")}</span>}</td>
            <td data-label={t("admin.operations.does")}>{[provider.stores && t("admin.operations.stores"), provider.processes && t("admin.operations.processes")].filter(Boolean).join(", ")}</td>
            <td className="ad-record-status"><span className={`ad-status${provider.allowed ? "" : " refused"}`}>{provider.allowed ? t("admin.operations.allowed") : t("admin.operations.notAllowed")}</span></td>
          </tr>)}</tbody>
        </table></div>}
      </section>

      <section className="ad-section" aria-labelledby="op-pending">
        <h2 id="op-pending">{t("admin.operations.pending")}</h2>
        {report.pending.length === 0 ? <p className="ad-message">{t("admin.operations.nonePending")}</p>
          : <ul>{report.pending.map((setting) => {
              const translations = setting.translations && Object.fromEntries(Object.entries(setting.translations).flatMap(([tag, entry]) => entry.label !== undefined ? [[tag, entry.label]] : []));
              return <li key={setting.key}>{pickLocalized(setting.label, translations, locale, `admin.setting.${setting.key}.label`)} <code className="ad-code">{setting.key}</code></li>;
            })}</ul>}
      </section>
    </>}
  </>;
}
