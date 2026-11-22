import { useEffect, useState, type CSSProperties } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { AppsLauncher, errorText } from "@open-workspace/client-core/shell";
import { Building } from "@open-workspace/client-core/ui/icons";
import { getHome, type Home } from "./api";
import { SiteFrame } from "./SiteFrame";
import "./sites.css";

/*
 * The company home (S4; SITE-12), at the workspace's own address /company: the workspace draws its header, the logo,
 * the name and the navigation in the home's theme, and below them a frame of the published release from the Sites
 * origin, with its bridge as for any Site. Navigation items lead to a page of the Site, which opens in the frame, to a
 * resource of the workspace, or to an outside address; the server leaves out those the person may not open.
 */
export default function Company(props: AppPageProps) {
  const t = useT();
  const [home, setHome] = useState<Home>();
  const [failure, setFailure] = useState("");
  const [page, setPage] = useState<string>();
  useEffect(() => { void getHome().then(setHome, (error: unknown) => setFailure(errorText(error))); }, []);
  useEffect(() => { if (home?.name) document.title = home.name; }, [home?.name]);

  const message = (title: string, text: string) => <div className="ss-company-message">
    <ProductBar app={props.app}/>
    <main className="message"><Building size={48}/><h1>{title}</h1><p>{text}</p><a href="#/files">{t("sites.home.backToFiles")}</a></main>
  </div>;
  if (failure) return message(t("sites.home.cannotOpen"), failure);
  if (!home) return <main className="message" role="status">{t("sites.opening")}</main>;
  if (!home.designated) return message(t("sites.home.none"), t("sites.home.noneHint"));
  if (!home.canView) return message(t("sites.home.denied", { name: home.name ?? "" }), t("sites.home.deniedHint"));
  if (!home.published) return message(home.name ?? "", t("sites.home.notPublished"));

  const theme = { "--ss-home-primary": home.theme?.primary ?? "#1a73e8", "--ss-home-surface": home.theme?.surface ?? "#ffffff" } as CSSProperties;
  return <div className="ss-company" style={theme}>
    <header className="ss-company-bar">
      <a className="ss-company-brand" href="#/company" onClick={() => setPage(undefined)}>
        {home.logo ? <img src={home.logo} alt="" width={40} height={40}/> : <Building size={32}/>}
        <span>{home.name}</span>
      </a>
      <nav aria-label={t("sites.home.navigation")}>
        {home.navigation?.map((item) => "page" in item.target
          ? <button key={item.label} type="button" aria-current={page === item.target.page} onClick={() => setPage((item.target as { page: string }).page)}>{item.label}</button>
          : "url" in item.target ? <a key={item.label} href={item.target.url} target="_blank" rel="noreferrer">{item.label}</a>
          : <a key={item.label} href={`#/open/${item.target.resource.id}`}>{item.label}</a>)}
      </nav>
      <span className="ss-bar-gap"/>
      {home.canPublish && home.site && <a className="ss-company-edit" href={`#/file/${home.site}`}>{t("sites.home.edit")}</a>}
      <span className="ss-company-tools"><AppsLauncher current={props.app.id}/><AccountMenu/></span>
    </header>
    <SiteFrame target={{ home: true, page }} title={home.name ?? t("sites.home.title")} className="ss-company-frame"/>
  </div>;
}
