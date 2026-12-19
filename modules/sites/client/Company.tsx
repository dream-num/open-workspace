import { Suspense, useCallback, useEffect, useState, type CSSProperties } from "react";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import { apps, type AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { COMPANY_HOME, companyHomeEvents, HOME_PAGE, siteResourceAddress, type CompanyHome, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SiteFrame } from "./SiteFrame";
import "./sites.css";

/*
 * The company home (S4; docs/design/sites.md, section 3): the Site an organization's administrators designated, at the
 * workspace's own address `#/company`. The workspace draws the header, with the organization's logo and name where a
 * product has its mark, and the navigation Admin keeps, in the colors Admin set; below them the published release
 * runs in its frame from the Sites' origin, as any Site does. Designating another Site, publishing and restoring change
 * what the frame shows and never the address. The page under the header is `#/company/<page of the Site>`.
 */

export default function Company({ app, route }: AppPageProps) {
  const t = useT();
  const who = useSession();
  const page = route.split("/").slice(2).join("/") || undefined;
  const [home, setHome] = useState<CompanyHome>();
  const [failure, setFailure] = useState<{ code: string; message: string }>();
  const [reloads, setReloads] = useState(0);
  const load = useCallback(() => {
    callCapability<CompanyHome>("sites.home.get").then((found) => { setHome(found); setFailure(undefined); setReloads((count) => count + 1); },
      (error: unknown) => { setHome(undefined); setFailure({ code: error instanceof CapabilityRefusal ? error.code : "internal", message: errorText(error) }); });
  }, []);
  useEffect(load, [load]);
  useLiveEvents([...companyHomeEvents], load, load);
  // The tab is named as the organization named its home.
  useEffect(() => { if (home) document.title = home.name; }, [home, route]);

  const address = (item: SiteNavigationItem) => "page" in item.target ? `${COMPANY_HOME}/${item.target.page}`
    : "url" in item.target ? item.target.url : siteResourceAddress(item.target.resource);
  const current = (item: SiteNavigationItem) => "page" in item.target && item.target.page === (page ?? HOME_PAGE);
  const navigation = home?.navigation.length ? <nav aria-label={t("sites.company.navigation")}>
    {home.navigation.map((item, index) => {
      const href = address(item);
      if (!href) return null;
      return "url" in item.target ? <a key={index} href={href} target="_blank" rel="noopener noreferrer">{item.label}</a>
        : <a key={index} href={href} aria-current={current(item) ? "page" : undefined}>{item.label}</a>;
    })}
  </nav> : undefined;
  const colors = home ? { "--ph-brand-primary": home.theme.primary, ...(home.theme.surface ? { "--ss-company-surface": home.theme.surface } : {}) } as CSSProperties : undefined;
  const administrator = administers(who?.principal?.workspace?.role);

  return <PageSurface
    mode="workspace"
    app={app}
    className="ph ss-company"
    style={colors}
    brand={home ? { name: home.name, logo: home.logo } : undefined}
    barNavigation={navigation}
  >
    {(home || failure?.code === "not_found") && apps().map(({ id, companyHome: Entry }) => Entry && <Suspense key={id} fallback={<LoadingBar/>}><Entry/></Suspense>)}
    {failure ? <main className="message ss-company-message" role="alert">
      <h1>{failure.code === "not_found" ? t("sites.company.none") : failure.code === "forbidden" ? t("sites.company.needAccess") : t("sites.cannotOpen")}</h1>
      <p>{failure.code === "not_found" ? t("sites.company.noneHint") : failure.code === "forbidden" ? t("sites.company.needAccessHint") : failure.message}</p>
      {failure.code === "not_found" && administrator ? <a href="#/admin/p/sites.settings">{t("sites.company.setUp")}</a> : <a href="#/files">{t("sites.company.backToFiles")}</a>}
    </main>
      : !home ? <main><LoadingBar label={t("sites.opening")}/></main>
      : home.release === null ? <main className="message ss-company-message">
        <h1>{t("sites.company.notPublished")}</h1>
        <p>{t("sites.company.notPublishedHint")}</p>
      </main>
      : <main className="ss-company-page">
        <SiteFrame target={{ site: home.site, page }} title={home.name} className="ss-company-frame" ownNavigation={false} reload={reloads}/>
      </main>}
  </PageSurface>;
}
