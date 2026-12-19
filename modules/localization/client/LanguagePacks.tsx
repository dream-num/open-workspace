import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { englishMessages, localeNames, useLocale, useT } from "@open-workspace/client-core/i18n";
import { refreshLocalization } from "@open-workspace/client-core/localization";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import {
  catalogCapabilities as capabilities, type CatalogList, type LanguagePackVersion, type LanguagePackView, type PackEntry, type PackValidation,
} from "@open-workspace/core/language-packs";
import { coverage } from "@open-workspace/intl/packs";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./packs.css";

/*
 * Admin › Account › Language packs (G3.2; GLB-022 to GLB-024). Google's Admin console has no language packs; the list
 * follows its Account pages and the language list of a person's Google Account settings (docs/ui/admin.md). The
 * overview lists the interface languages with what the release has of each and the organization's pack. A language's
 * page changes texts one by one or takes a whole pack as a file, checks it, publishes it as the next version, and
 * publishes an earlier version again. Coverage is counted here, against the release's English this page has: a text
 * written for an older source counts as missing (GAT-03).
 */

type Entries = Record<string, PackEntry>;
const PAGE = "#/admin/p/localization.packs";

export default function LanguagePacks({ route }: AdminPageProps) {
  const locale = decodeURIComponent(route.split("/")[0] ?? "");
  return locale ? <Language key={locale} locale={locale}/> : <Overview/>;
}

function stateLabel(state: "complete" | "partial" | "fallback") {
  return `localization.packs.state.${state}`;
}

function Overview() {
  const t = useT();
  const [list, setList] = useState<CatalogList>();
  const [error, setError] = useState("");
  useEffect(() => { void callCapability<CatalogList>(capabilities.list.id).then(setList, (failure) => setError(errorText(failure))); }, []);
  return <>
    <h1>{t("localization.packs.title")}</h1>
    <p className="ad-lead">{t("localization.packs.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {!list && !error && <LoadingBar label={t("localization.packs.loading")}/>}
    {list && <>
      <p className="ad-message">{t(list.mode === "managed" ? "localization.packs.mode.managed" : "localization.packs.mode.bundled")}</p>
      <div className="ad-scroll"><table className="ad-table ad-records lp-table" aria-label={t("localization.packs.languages")}>
        <thead><tr><th>{t("localization.packs.language")}</th><th>{t("localization.packs.release")}</th><th>{t("localization.packs.organizationPack")}</th><th/></tr></thead>
        <tbody>{list.languages.map((language) => {
          const usable = language.bundled === "complete" || list.mode === "managed" || language.pack;
          return <tr key={language.locale}>
            <td className="ad-record-title"><span lang={language.locale}>{localeNames[language.locale] ?? language.locale}</span> <code className="ad-code">{language.locale}</code></td>
            <td className="ad-record-status"><span className={`ad-status lp-${language.bundled}`}>{t(stateLabel(language.bundled))}</span></td>
            <td data-label={t("localization.packs.organizationPack")}>{language.pack ? t("localization.packs.version", { version: language.pack.version, entries: language.pack.entries, reviewed: language.pack.reviewed }) : t("localization.packs.none")}</td>
            <td className="ad-row-actions">{usable
              ? <a className="ad-button" href={`${PAGE}/${encodeURIComponent(language.locale)}`} aria-label={t("localization.packs.open", { language: localeNames[language.locale] ?? language.locale })}>{t("localization.packs.manage")}</a>
              : <span className="ad-hint">{t("localization.packs.needsManaged")}</span>}</td>
          </tr>;
        })}</tbody>
      </table></div>
    </>}
  </>;
}

function Language({ locale }: { locale: string }) {
  const t = useT();
  const shown = useLocale();
  const name = localeNames[locale] ?? locale;
  const [english, setEnglish] = useState<ReadonlyMap<string, string>>();
  const [view, setView] = useState<LanguagePackView | null>();
  const [entries, setEntries] = useState<Entries>({});
  const [glossary, setGlossary] = useState("");
  const [id, setId] = useState("");
  const [text, setText] = useState("");
  const [reviewed, setReviewed] = useState(true);
  const [checked, setChecked] = useState<PackValidation>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const answer = await callCapability<LanguagePackView>(capabilities.get.id, { locale }).catch((failure: unknown) => {
      if ((failure as { code?: string }).code === "not_found") return null;
      throw failure;
    });
    setView(answer);
    setEntries(answer?.entries ?? {});
    setGlossary(answer?.current.glossary ?? "");
    setChecked(undefined);
  }, [locale]);
  useEffect(() => {
    void englishMessages().then(setEnglish);
    load().catch((failure: unknown) => setError(errorText(failure)));
  }, [load]);

  const expectedVersion = view?.current.version ?? 0;
  const draft = () => ({ locale, entries, ...(glossary.trim() ? { glossary: glossary.trim() } : {}) });
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try { await work(); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); }
  };
  const check = () => run(async () => setChecked(await callCapability<PackValidation>(capabilities.validate.id, draft())));
  const publish = () => run(async () => {
    const version = await callCapability<LanguagePackVersion>(capabilities.publish.id, { ...draft(), expectedVersion });
    await load();
    // The administrator sees their organization's new texts at once; others' pages follow the published event.
    await refreshLocalization().catch(() => undefined);
    setNotice(t("localization.packs.published", { version: version.version }));
  });
  const restore = (version: number) => run(async () => {
    const restored = await callCapability<LanguagePackVersion>(capabilities.rollback.id, { locale, version, expectedVersion });
    await load();
    await refreshLocalization().catch(() => undefined);
    setNotice(t("localization.packs.restored", { version: restored.restores ?? version, current: restored.version }));
  });

  function addText(event: FormEvent) {
    event.preventDefault();
    setError("");
    const source = english?.get(id.trim());
    if (source === undefined) { setError(t("localization.packs.unknownId")); return; }
    setEntries((current) => ({ ...current, [id.trim()]: { source, text, reviewed } }));
    setChecked(undefined);
    setId("");
    setText("");
  }
  function remove(message: string) {
    setEntries((current) => {
      const rest = { ...current };
      delete rest[message];
      return rest;
    });
    setChecked(undefined);
  }
  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    try {
      const read = JSON.parse(await file.text()) as { locale?: string; entries?: Entries };
      if (!read.entries || typeof read.entries !== "object" || (read.locale && read.locale !== locale)) throw new Error(t("localization.packs.badFile", { language: locale }));
      setEntries(read.entries);
      setChecked(undefined);
    } catch (failure) {
      setError(errorText(failure));
    }
  }
  function download() {
    // Every message this page knows, with the pack's text where it has one: what a translator fills in.
    const all: Entries = {};
    for (const [message, source] of english ?? []) all[message] = entries[message]?.source === source ? entries[message] : { source, text: "", reviewed: false };
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify({ locale, entries: all }, null, 2)], { type: "application/json" }));
    link.download = `${locale}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  const counted = english && coverage(english, entries);
  const changed = JSON.stringify(entries) !== JSON.stringify(view?.entries ?? {}) || glossary.trim() !== (view?.current.glossary ?? "");
  return <>
    <p className="lp-back"><a className="ad-link" href={PAGE}>{t("localization.packs.title")}</a></p>
    <h1><span lang={locale}>{name}</span> <code className="ad-code">{locale}</code></h1>
    <p className="ad-lead">{t("localization.packs.languageLead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {view === undefined && !error && <LoadingBar label={t("localization.packs.loading")}/>}

    {view !== undefined && <section className="ad-section" aria-labelledby="lp-coverage">
      <h2 id="lp-coverage">{t("localization.packs.coverage")}</h2>
      <div className="ad-card lp-panel">
        <p className="ad-message">{view ? t("localization.packs.current", { version: view.current.version, when: formatWhen(Date.parse(view.current.publishedAt), shown) }) : t("localization.packs.notPublished")}</p>
        {counted && <div className="ad-message lp-coverage-status" data-testid="lp-coverage">
          <span className={`ad-status lp-${counted.state}`}>{t(stateLabel(counted.state))}</span>
          <span>{t("localization.packs.counts", { total: counted.total, translated: counted.translated, reviewed: counted.reviewed, stale: counted.stale.length })}</span>
        </div>}
      </div>
    </section>}

    {view !== undefined && <section className="ad-section" aria-labelledby="lp-texts">
      <h2 id="lp-texts">{t("localization.packs.texts")}</h2>
      <div className="ad-card lp-panel">
        <form className="lp-add" onSubmit={addText}>
          <label className="ad-field">{t("localization.packs.messageId")}
            <input className="ad-input" value={id} onChange={(event) => setId(event.target.value)} list="lp-ids" required/></label>
          <datalist id="lp-ids">{[...english?.keys() ?? []].slice(0, 5000).map((message) => <option key={message} value={message}/>)}</datalist>
          <label className="ad-field lp-text">{t("localization.packs.text")}
            <input className="ad-input" value={text} onChange={(event) => setText(event.target.value)} required/></label>
          <div className="lp-add-end">
            <label className="ad-switch"><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)}/>{t("localization.packs.reviewed")}</label>
            <button type="submit" className="ad-button">{t("localization.packs.add")}</button>
          </div>
        </form>
        {id && english?.has(id.trim()) && <p className="ad-hint">{t("localization.packs.source", { source: english.get(id.trim())! })}</p>}
        <div className="lp-subpanel">
          <div className="ad-actions">
            <label className="ad-button lp-file">{t("localization.packs.upload")}
              <input type="file" accept="application/json,.json" className="ad-hidden" onChange={(event) => void upload(event)}/></label>
            <button type="button" className="ad-button" onClick={download} disabled={!english}>{t("localization.packs.download")}</button>
          </div>
        </div>
        {Object.keys(entries).length > 0 && <div className="ad-scroll"><table className="ad-table ad-records" aria-label={t("localization.packs.texts")}>
          <thead><tr><th>{t("localization.packs.messageId")}</th><th>{t("localization.packs.sourceColumn")}</th><th>{t("localization.packs.text")}</th><th/></tr></thead>
          <tbody>{Object.entries(entries).slice(0, 200).map(([message, entry]) => <tr key={message}>
            <td className="ad-record-title"><code className="ad-code">{message}</code></td>
            <td data-label={t("localization.packs.sourceColumn")}>{entry.source}{english && english.get(message) !== entry.source && <span className="ad-pending"> {t("localization.packs.outdated")}</span>}</td>
            <td data-label={t("localization.packs.text")} lang={locale}>{entry.text}{!entry.reviewed && <span className="ad-hint"> {t("localization.packs.draft")}</span>}</td>
            <td className="ad-row-actions"><button type="button" className="ad-link" onClick={() => remove(message)} aria-label={t("localization.packs.removeText", { id: message })}>{t("localization.packs.remove")}</button></td>
          </tr>)}</tbody>
        </table></div>}
        {Object.keys(entries).length > 200 && <p className="ad-hint">{t("localization.packs.more", { count: Object.keys(entries).length - 200 })}</p>}
        <div className="lp-subpanel">
          <label className="ad-field lp-glossary">{t("localization.packs.glossary")}
            <input className="ad-input" value={glossary} onChange={(event) => { setGlossary(event.target.value); setChecked(undefined); }}/></label>
          <div className="ad-actions">
            <button type="button" className="ad-button" onClick={() => void check()} disabled={busy}>{t("localization.packs.check")}</button>
            <button type="button" className="ad-button primary" onClick={() => void publish()} disabled={busy || !changed || !Object.keys(entries).length}>{t("localization.packs.publish")}</button>
          </div>
        </div>
        {checked && <div className="lp-findings" role="status">
          <p className="ad-message">{checked.valid ? t("localization.packs.valid", { entries: checked.entries, reviewed: checked.reviewed }) : t("localization.packs.invalid", { count: checked.problems.length })}</p>
          {[...checked.problems.map((finding) => ({ ...finding, warning: false })), ...checked.warnings.map((finding) => ({ ...finding, warning: true }))].slice(0, 100)
            .map((finding, index) => <p key={index} className={finding.warning ? "ad-hint" : "ad-error"}>{finding.message}</p>)}
        </div>}
      </div>
    </section>}

    {view && <section className="ad-section" aria-labelledby="lp-history">
      <h2 id="lp-history">{t("localization.packs.history")}</h2>
      <table className="ad-table ad-records" aria-labelledby="lp-history">
        <thead><tr><th>{t("localization.packs.versionColumn")}</th><th>{t("localization.packs.publishedBy")}</th><th>{t("localization.packs.publishedAt")}</th><th>{t("localization.packs.textsColumn")}</th><th/></tr></thead>
        <tbody>{view.history.map((version) => <tr key={version.version}>
          <td className="ad-record-title">{version.version}{version.restores ? ` · ${t("localization.packs.restores", { version: version.restores })}` : ""}</td>
          <td data-label={t("localization.packs.publishedBy")}>{version.publishedBy}</td>
          <td data-label={t("localization.packs.publishedAt")}>{formatWhen(Date.parse(version.publishedAt), shown)}</td>
          <td data-label={t("localization.packs.textsColumn")}>{t("localization.packs.entryCounts", { entries: version.entries, reviewed: version.reviewed })}</td>
          <td className="ad-row-actions">{version.version !== view.current.version && <button type="button" className="ad-button" disabled={busy}
            onClick={() => void restore(version.version)} aria-label={t("localization.packs.restoreVersion", { version: version.version })}>{t("localization.packs.restore")}</button>}</td>
        </tr>)}</tbody>
      </table>
    </section>}
  </>;
}
