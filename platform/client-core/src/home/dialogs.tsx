import { ExternalLink } from "../ui/icons";
import { useEffect, useState, type ReactNode } from "react";
import { Modal } from "../shell";
import { localeNames, useLocale, useT } from "../i18n";
import { chooseInterfaceLocale, interfaceLocales } from "../localization";
import { serverStatus, type ServerStatus } from "../server";
import { filesPlace } from "../storage";
import { usePreference, writePreference } from "./preferences";

/** A modal dialog with a title; the dialogs of Drive and of the product home pages share it. */
export function Dialog({ title, className, onClose, children }: {
  title: string; className?: string; onClose: () => void; children: ReactNode;
}) {
  return <Modal className={className} labelledBy="ph-dialog-title" onClose={onClose}>
    <h2 id="ph-dialog-title">{title}</h2>
    {children}
  </Modal>;
}

/** The settings every page of the workspace shares, kept in this browser. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const templatesHidden = usePreference("templates") === "hidden";
  const convertUploads = usePreference("convert-uploads") === "on";
  // Covers are the one setting that is not the user's to change here: the workspace server either draws them or not.
  const [server, setServer] = useState<ServerStatus | null>();
  useEffect(() => { void serverStatus(true).then((status) => setServer(status ?? null)); }, []);
  const covers = server?.modules.covers;
  const coverNote = covers?.ready ? t("workspace.theWorkspaceServerDrawsAFiles")
    : !server || !covers ? t("workspace.startTheWorkspaceServerPnpmServe")
    : covers.reason === "browser" ? t("workspace.theWorkspaceServerNeedsChromeChromium")
    : t("workspace.runPnpmBuildRenderOnceAnd");
  return <Dialog title={t("workspace.settings")} className="ph-settings" onClose={onClose}>
    <label>{t("workspace.language")}<select value={locale} disabled={interfaceLocales().length < 2} onChange={(event) => chooseInterfaceLocale(event.target.value)}>
      {interfaceLocales().map((entry) => <option key={entry} value={entry}>{localeNames[entry]}</option>)}
    </select></label>
    <label className="ph-check"><input type="checkbox" checked={!templatesHidden}
      onChange={(event) => writePreference("templates", event.target.checked ? null : "hidden")}/>
      <span>{t("workspace.displayRecentTemplatesOnHomeScreens")}</span></label>
    <label className="ph-check"><input type="checkbox" checked={convertUploads}
      onChange={(event) => writePreference("convert-uploads", event.target.checked ? "on" : null)}/>
      <span>{t("workspace.convertUploads")}<small>{t("workspace.wordExcelAndPowerPointFilesBecome")}</small></span></label>
    <label className="ph-check"><input type="checkbox" checked={Boolean(covers?.ready)} disabled readOnly/>
      <span>{t("workspace.fileCovers")}<small>{server === undefined ? "\u00a0" : coverNote}</small></span></label>
    <label className="ph-check"><input type="checkbox" checked disabled readOnly/>
      <span>{t("workspace.offline")}<small>{t(filesPlace().note)}</small></span></label>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.oK")}</button></div>
  </Dialog>;
}

export function HelpDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const shortcut = /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
  return <Dialog title={t("workspace.helpFeedback")} className="ph-help" onClose={onClose}>
    <dl>
      <dt>{t("workspace.search")}</dt><dd>{t("workspace.searchShortcut", { key: shortcut })}</dd>
      <dt>{t("workspace.whereFilesAreSaved")}</dt><dd>{t(filesPlace().note)}</dd>
      <dt>{t("workspace.editorDocumentation")}</dt><dd><a href="https://docs.univer.ai" target="_blank" rel="noreferrer">docs.univer.ai <ExternalLink size={14}/></a></dd>
    </dl>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.oK")}</button></div>
  </Dialog>;
}
