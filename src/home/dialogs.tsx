import { ExternalLink } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { localeNames, locales, setLocale, useLocale, useT, type Locale } from "../i18n";
import { usePreference, writePreference } from "./preferences";

/** A modal dialog with a title; the dialogs of Drive and of the product home pages share it. */
export function Dialog({ title, className, onClose, children }: {
  title: string; className?: string; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={`app-dialog ${className ?? ""}`} onCancel={onClose} aria-labelledby="ph-dialog-title">
    <h2 id="ph-dialog-title">{title}</h2>
    {children}
  </dialog>;
}

/** The settings every page of the workspace shares, kept in this browser. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const templatesHidden = usePreference("templates") === "hidden";
  const convertUploads = usePreference("convert-uploads") === "on";
  return <Dialog title={t("Settings")} className="ph-settings" onClose={onClose}>
    <label>{t("Language")}<select value={locale} onChange={(event) => setLocale(event.target.value as Locale)}>
      {locales.map((entry) => <option key={entry} value={entry}>{localeNames[entry]}</option>)}
    </select></label>
    <label className="ph-check"><input type="checkbox" checked={!templatesHidden}
      onChange={(event) => writePreference("templates", event.target.checked ? null : "hidden")}/>
      <span>{t("Display recent templates on home screens")}</span></label>
    <label className="ph-check"><input type="checkbox" checked={convertUploads}
      onChange={(event) => writePreference("convert-uploads", event.target.checked ? "on" : null)}/>
      <span>{t("Convert uploads")}<small>{t("Word, Excel and PowerPoint files become editor files when they are uploaded. Otherwise they are kept as they are and can be opened with an editor later.")}</small></span></label>
    <label className="ph-check"><input type="checkbox" checked disabled readOnly/>
      <span>{t("Offline")}<small>{t("Files in this workspace are stored on this device and open without a connection.")}</small></span></label>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("OK")}</button></div>
  </Dialog>;
}

export function HelpDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const shortcut = /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
  return <Dialog title={t("Help & Feedback")} className="ph-help" onClose={onClose}>
    <dl>
      <dt>{t("Search")}</dt><dd>{t("Press / or {0} to search the files on this page.").replace("{0}", shortcut)}</dd>
      <dt>{t("Where files are saved")}</dt><dd>{t("Files in this workspace are stored on this device and open without a connection.")}</dd>
      <dt>{t("Editor documentation")}</dt><dd><a href="https://docs.univer.ai" target="_blank" rel="noreferrer">docs.univer.ai <ExternalLink size={14}/></a></dd>
    </dl>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("OK")}</button></div>
  </Dialog>;
}
