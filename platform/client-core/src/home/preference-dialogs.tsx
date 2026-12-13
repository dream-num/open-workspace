import { ExternalLink } from "../ui/icons";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { useEffect, useState } from "react";
import { localeNames, useLocale, useT } from "../i18n";
import { chooseInterfaceLocale, interfaceLocales } from "../localization";
import { serverStatus, type ServerStatus } from "../server";
import { filesPlace } from "../storage";
import { Dialog } from "./dialogs";
import { usePreference, writePreference } from "./preferences";

/** The preferences shared by the workspace home pages. */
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
    : covers.reason === "unconfigured" ? t("workspace.coversUnconfigured")
    : covers.reason === "unavailable" ? t("workspace.coversUnavailable")
    : covers.reason === "browser" ? t("workspace.theWorkspaceServerNeedsChromeChromium")
    : t("workspace.runPnpmBuildRenderOnceAnd");
  return <Dialog title={t("workspace.settings")} className="ph-settings" onClose={onClose}>
    <label>{t("workspace.language")}<Select value={locale} disabled={interfaceLocales().length < 2} onChange={(event) => chooseInterfaceLocale(event.target.value)}>
      {interfaceLocales().map((entry) => <option key={entry} value={entry}>{localeNames[entry]}</option>)}
    </Select></label>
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
    <div className="dialog-actions"><Button variant="text" className="text-button" onClick={onClose}>{t("workspace.oK")}</Button></div>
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
    <div className="dialog-actions"><Button variant="text" className="text-button" onClick={onClose}>{t("workspace.oK")}</Button></div>
  </Dialog>;
}
