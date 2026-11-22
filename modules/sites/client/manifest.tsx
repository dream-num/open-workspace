import { lazy } from "react";
import type { AppManifest, MiniatureProps } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { AppWindow, Building } from "@open-workspace/client-core/ui/icons";
import { SITE_KIND } from "@open-workspace/sites-contracts";

registerMessages("sites", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/** The colors of each template's small picture: its banner and its page. */
const looks: Record<string, [string, string]> = {
  event: ["#c5221f", "#ffffff"], club: ["#0b8043", "#ffffff"], project: ["#1a73e8", "#ffffff"], team: ["#e37400", "#fffbf5"], "help-center": ["#7b1fa2", "#faf5ff"],
};

/** A Site drawn small: a banner over a few lines of page, in its template's colors. */
function SiteMiniature({ templateId }: MiniatureProps) {
  const [banner, page] = looks[templateId ?? ""] ?? ["#5e35b1", "#ffffff"];
  return <svg viewBox="0 0 160 120" width="100%" height="100%" aria-hidden preserveAspectRatio="xMidYMid slice">
    <rect width="160" height="120" fill={page}/>
    <rect width="160" height="46" fill={banner}/>
    <rect x="14" y="20" width="70" height="8" rx="2" fill="#ffffff" opacity=".9"/>
    {[60, 72, 84].map((y) => <rect key={y} x="14" y={y} width={y === 84 ? 80 : 120} height="5" rx="2" fill="#dadce0"/>)}
    <rect x="14" y="98" width="36" height="10" rx="2" fill={banner}/>
  </svg>;
}

/**
 * Sites: websites for teams and projects (S1). Its home is the editors' start page with Google Sites' templates; a Site
 * is a file of its own kind, opened in the Sites editor from there or from Drive. Published sites and previews of the
 * draft are pages of the app (`#/sites/view/…`, `#/sites/preview/…`).
 */
export const sites: AppManifest = {
  id: "sites",
  name: "Sites",
  color: "#5e35b1",
  icon: AppWindow,
  Page: lazy(() => import("./Sites")),
  title: (route, _files, t) => route.startsWith("/sites/preview/") ? t("sites.previewTitle") : undefined,
  kinds: [{
    id: SITE_KIND, label: "Site", plural: "Sites", title: "Untitled site", color: "#5e35b1", icon: AppWindow, frame: "sheet",
    View: lazy(() => import("./Editor")), Miniature: SiteMiniature,
    templates: [
      { id: "event", name: "Event", subtitle: "Personal" },
      { id: "club", name: "Club", subtitle: "Personal" },
      { id: "project", name: "Project", subtitle: "Work" },
      { id: "team", name: "Team", subtitle: "Work" },
      { id: "help-center", name: "Help center", subtitle: "Work" },
    ],
  }],
};

/**
 * The company home (S4; SITE-12): the organization's official Site at the workspace's own address, /company, and a
 * place in the launcher. Its page says so when there is none, or when the person is not in its audience.
 */
export const company: AppManifest = {
  id: "company",
  name: "Company home",
  messages: "sites",
  service: "sites",
  color: "#0b8043",
  icon: Building,
  Page: lazy(() => import("./Company")),
};

/*
 * Landing after signing in (SITE-12): a page opened at the workspace's start, as signing in leaves it, goes to the
 * company home for the people in its audience while the organization lets them land there. Other addresses are left
 * as they are. The platform has no place for this yet, so the app that owns the company home does it as it loads.
 */
const atStart = () => location.hash === "" || location.hash === "#" || location.hash === "#/";
if (typeof window !== "undefined" && atStart()) {
  void callCapability<{ canView?: boolean; landing?: boolean; published?: boolean }>("sites.home.get")
    .then((home) => { if (home.canView && home.landing && home.published && atStart()) location.replace("#/company"); }, () => undefined);
}
