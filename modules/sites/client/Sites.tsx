import { useEffect, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { useOpenPanel } from "@open-workspace/client-core/panels";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { FileAppHome } from "@open-workspace/client-core/home";
import { useT } from "@open-workspace/client-core/i18n";
import { Monitor, Pencil, RectangleVertical, Smartphone, X } from "@open-workspace/client-core/ui/icons";
import { getProject, type Project } from "./api";
import { RepairNotice } from "./Bindings";
import { SiteFrame } from "./SiteFrame";
import { useSiteAssistant } from "./useSiteAssistant";
import "./sites.css";

/*
 * The Sites app (S1): its home is the editors' start page, as Google Sites' is: a strip of templates to start a new site,
 * then the recent sites (docs/ui/sites.md). A Site opens in its editor from there or from Drive. Beside it, the app shows
 * a published site (`#/sites/view/<site>`) across the whole window, and a preview of the draft (`#/sites/preview/<site>/<version>`)
 * with Google Sites' preview bar of device sizes. Both are frames from the Site's own origin.
 */

/** The preview's device sizes: a phone and a tablet held upright, as Chrome's device toolbar names them, and the whole window. */
const devices = { phone: 412, tablet: 820, large: 0 } as const;
type Device = keyof typeof devices;

function Preview({ site, version }: { site: string; version: number }) {
  const t = useT();
  const [device, setDevice] = useState<Device>("large");
  const [name, setName] = useState("");
  const width = devices[device];
  const back = () => { if (history.length > 1) history.back(); else location.hash = `#/file/${site}`; };
  return <div className="ss-preview">
    <RepairNotice site={site} version={version}/>
    <div className={`ss-preview-stage ${width ? "framed" : ""}`}>
      <div className="ss-preview-device" style={width ? { width } : undefined}>
        <SiteFrame target={{ site, version }} title={name ? t("sites.previewOf", { name }) : t("sites.previewTitle")} className="ss-preview-frame" onOpened={(frame) => setName(frame.info.name)}/>
      </div>
    </div>
    <div className="ss-preview-bar" role="toolbar" aria-label={t("sites.previewTools")}>
      {(Object.keys(devices) as Device[]).map((choice) => {
        const Icon = choice === "phone" ? Smartphone : choice === "tablet" ? RectangleVertical : Monitor;
        return <button key={choice} type="button" aria-pressed={device === choice} aria-label={t(`sites.device.${choice}`)} title={t(`sites.device.${choice}`)}
          onClick={() => setDevice(choice)}><Icon size={24}/></button>;
      })}
      <span className="ss-preview-divider" aria-hidden/>
      <button type="button" aria-label={t("sites.exitPreview")} title={t("sites.exitPreview")} onClick={back}><X size={24}/></button>
    </div>
  </div>;
}

function Published({ site, page }: { site: string; page?: string }) {
  const t = useT();
  const [project, setProject] = useState<Project>();
  const [name, setName] = useState("");
  useEffect(() => { void getProject(site).then(setProject, () => undefined); }, [site]);
  useEffect(() => { if (name) document.title = name; }, [name]);
  return <div className="ss-published">
    <SiteFrame target={{ site, page }} title={name || t("sites.publishedSite")} className="ss-published-frame" onOpened={(frame) => setName(frame.info.name)}/>
    {/* Google Sites offers its editors a way back to the editor from the published site. */}
    {project?.access.canEdit && <a className="ss-edit-fab" href={`#/file/${project.id}`} aria-label={t("sites.editSite")} title={t("sites.editSite")}><Pencil size={24}/></a>}
  </div>;
}

function SitesHome(props: AppPageProps) {
  const t = useT();
  const ready = useSiteAssistant();
  const panel = useOpenPanel();
  return <>
    <FileAppHome {...props}/>
    {ready && !panel && <button type="button" className="ss-build" onClick={() => focusSecretaryComposer({ starter: t("sites.buildPrompt") })}>
      <AgentEntryMark size={24}/>{t("sites.buildWithAi")}
    </button>}
  </>;
}

export default function Sites(props: AppPageProps) {
  const [, , view, site, rest = ""] = props.route.split("/");
  if (view === "view" && site) {
    const page = props.route.split("/").slice(4).join("/");
    return <Published key={props.route} site={decodeURIComponent(site)} page={page || undefined}/>;
  }
  if (view === "preview" && site && Number(rest) > 0) return <Preview key={props.route} site={site} version={Number(rest)}/>;
  return <SitesHome {...props}/>;
}
