import { useEffect, useId, useState, type FormEvent } from "react";
import { officeLocaleCapabilities as ids, type DocumentLocaleSettings, type DocumentLocaleUpdate, type EngineLimit } from "@open-workspace/core/office-locale";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { localeNames, useT } from "@open-workspace/client-core/i18n";
import { can } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./settings.css";

/*
 * File › Settings: the document's own locale, after Google Sheets' "Settings for this spreadsheet" and Google Docs'
 * File › Language (G6; GLB-035, GLB-036, GLB-041). What it shows is the document's, the same for everyone; saving
 * changes the settings through their update capability, never a value in the document. What Univer does not
 * apply yet (the calculation time zone, right-to-left content) is shown disabled with the reason, in the reader's
 * language; the server says the same in English to programs (`engine`).
 */

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const limitOf = (settings: DocumentLocaleSettings | undefined, field: EngineLimit["field"]) => settings?.engine.find((limit) => limit.field === field);

export function DocumentSettingsDialog({ file, onClose }: EditorDialogProps) {
  const t = useT();
  const [settings, setSettings] = useState<DocumentLocaleSettings>();
  const [contentLanguage, setContentLanguage] = useState("");
  const [calculationLocale, setCalculationLocale] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const calculates = file.kind === "sheet" || file.kind === "base";
  const editable = can(file, "canEdit");
  const id = useId();

  useEffect(() => {
    let active = true;
    callCapability<DocumentLocaleSettings>(ids.get, { id: file.id }).then((read) => {
      if (!active) return;
      setSettings(read);
      setContentLanguage(read.contentLanguage);
      setCalculationLocale(read.calculationLocale);
    }).catch((cause) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [file.id]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || saving) return;
    setSaving(true);
    setError("");
    try {
      const input: DocumentLocaleUpdate = { id: file.id, expectedVersion: settings.version, contentLanguage: contentLanguage.trim() };
      if (calculates) input.calculationLocale = calculationLocale.trim();
      await callCapability<DocumentLocaleSettings>(ids.update, input);
      onClose();
    } catch (cause) {
      setError(cause instanceof CapabilityRefusal && cause.code === "conflict" ? t("office.settings.conflict") : messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  const zone = limitOf(settings, "calculationTimeZone");
  const direction = limitOf(settings, "contentDirection");
  const formulas = limitOf(settings, "calculationLocale");
  const title = file.kind === "sheet" ? "office.settings.sheet" : file.kind === "slide" ? "office.settings.slide" : file.kind === "base" ? "office.settings.base" : "office.settings.document";
  return <Dialog className="office-settings" title={t(title)} onClose={onClose}>
    {!settings && !error && <LoadingBar label={t("office.settings.loading")}/>}
    {settings && <form onSubmit={save}>
      <div className="office-settings-field">
        <label htmlFor={`${id}-language`}>{t("office.settings.contentLanguage")}</label>
        <input id={`${id}-language`} list={`${id}-languages`} value={contentLanguage} required disabled={!editable} autoComplete="off"
          aria-describedby={`${id}-language-help`} onChange={(event) => setContentLanguage(event.target.value)}/>
        <span className="office-settings-help" id={`${id}-language-help`}>{t("office.settings.contentLanguageHelp")}</span>
      </div>
      {calculates && <>
        <div className="office-settings-field">
          <label htmlFor={`${id}-locale`}>{t("office.settings.locale")}</label>
          <input id={`${id}-locale`} list={`${id}-languages`} value={calculationLocale} required disabled={!editable} autoComplete="off"
            aria-describedby={`${id}-locale-help`} onChange={(event) => setCalculationLocale(event.target.value)}/>
          <span className="office-settings-help" id={`${id}-locale-help`}>{t("office.settings.localeHelp")}{formulas && <> {t("office.settings.limitLocale")}</>}</span>
        </div>
        <div className="office-settings-field">
          <label htmlFor={`${id}-zone`}>{t("office.settings.timeZone")}</label>
          {/* Kept from the start and shown, but not changed while Univer does not apply it (decision 0009). */}
          <SelectControl id={`${id}-zone`} value={settings.calculationTimeZone} disabled aria-describedby={`${id}-zone-help`} onChange={() => undefined}>
            <option value={settings.calculationTimeZone}>{settings.calculationTimeZone}</option>
          </SelectControl>
          {zone && <span className="office-settings-limit" id={`${id}-zone-help`}>{t("office.settings.limitTimeZone")}</span>}
        </div>
      </>}
      {settings.dateSystem && <div className="office-settings-field">
        <span className="office-settings-label" id={`${id}-dates`}>{t("office.settings.dateSystem")}</span>
        <output className="office-settings-output" aria-labelledby={`${id}-dates`} aria-describedby={`${id}-dates-help`}>{settings.dateSystem}</output>
        <span className="office-settings-help" id={`${id}-dates-help`}>{t("office.settings.dateSystemHelp")}</span>
      </div>}
      {direction && <div className="office-settings-field office-settings-check">
        <input id={`${id}-direction`} type="checkbox" disabled checked={false} aria-describedby={`${id}-direction-help`} onChange={() => undefined}/>
        <label htmlFor={`${id}-direction`}>{t("office.settings.rightToLeft")}</label>
        <span className="office-settings-limit" id={`${id}-direction-help`}>{t("office.settings.limitDirection")}</span>
      </div>}
      {settings.imported && <p className="office-settings-help" role="note">{t("office.settings.imported", {
        encoding: settings.imported.choices.encoding, delimiter: settings.imported.choices.delimiter === "\t" ? "Tab" : settings.imported.choices.delimiter,
        decimal: settings.imported.choices.decimalSeparator, dates: settings.imported.choices.dateOrder,
      })}</p>}
      {!editable && <p className="office-review-status" role="status">{t("workspace.askForAccess")}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("workspace.cancel")}</button>
        <button className="primary" type="submit" disabled={!editable || saving}>{t("office.settings.save")}</button>
      </div>
      <datalist id={`${id}-languages`}>{Object.entries(localeNames).map(([tag, label]) => <option key={tag} value={tag}>{label}</option>)}</datalist>
    </form>}
    {!settings && error && <>
      <p className="error" role="alert">{error}</p>
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.close")}</button></div>
    </>}
  </Dialog>;
}
