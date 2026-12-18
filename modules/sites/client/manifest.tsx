import { lazy } from "react";
import type { AppManifest, MiniatureProps } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Building } from "@open-workspace/client-core/ui/icons";
import { COMPANY_HOME, PUBLISHED_SITE, SITE_KIND, type CompanyHomeEntry } from "@open-workspace/sites-contracts";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";
import growth from "./covers/growth.webp?no-inline";
import revenue from "./covers/revenue.webp?no-inline";
import studio from "./covers/studio.webp?no-inline";
import folio from "./covers/folio.webp?no-inline";
import hub from "./covers/hub.webp?no-inline";

import servicesCover from "./covers/services.webp?no-inline";
import negativeCover from "./covers/negative.webp?no-inline";
import lightboxCover from "./covers/lightbox.webp?no-inline";
import typeCover from "./covers/type.webp?no-inline";
import cinemaCover from "./covers/cinema.webp?no-inline";
import projectsCover from "./covers/projects.webp?no-inline";
import advisorCover from "./covers/advisor.webp?no-inline";
import towerCover from "./covers/tower.webp?no-inline";
import moodCover from "./covers/mood.webp?no-inline";
import crimsonCover from "./covers/crimson.webp?no-inline";
import puppetCover from "./covers/puppet.webp?no-inline";
import valleyCover from "./covers/valley.webp?no-inline";
import blueprintCover from "./covers/blueprint.webp?no-inline";
import citrusCover from "./covers/citrus.webp?no-inline";
import launchCover from "./covers/launch.webp?no-inline";

const covers: Record<string, string> = {
  growth, revenue, studio, folio, hub,
  services: servicesCover,
  negative: negativeCover,
  lightbox: lightboxCover,
  type: typeCover,
  cinema: cinemaCover,
  projects: projectsCover,
  advisor: advisorCover,
  tower: towerCover,
  mood: moodCover,
  crimson: crimsonCover,
  puppet: puppetCover,
  valley: valleyCover,
  blueprint: blueprintCover,
  citrus: citrusCover,
  launch: launchCover,
};
const SitesMark = artworkIcon(sprite, "app-sites");

const SITE_PAGE_TYPE = ["sites", "page"].join(".");

registerMessages("sites", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/** The colors of each template's small picture: its banner and its page. */
const looks: Record<string, [string, string]> = {
  event: ["#c5221f", "#ffffff"], club: ["#0b8043", "#ffffff"], project: ["#1a73e8", "#ffffff"], team: ["#e37400", "#fffbf5"], "help-center": ["#7b1fa2", "#faf5ff"],
};

/** A Site drawn small: a banner over a few lines of page, in its template's colors. */
function SiteMiniature({ templateId }: MiniatureProps) {
  if (templateId && Object.hasOwn(covers, templateId)) {
    return <img src={covers[templateId]} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }}/>;
  }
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
  description: "Build a site from a template or with AI, edit it together and preview it before publishing.",
  color: "#5069ca",
  icon: SitesMark,
  startPage: true,
  Page: lazy(() => import("./Sites")),
  publicPage: { path: "public-sites", Page: lazy(() => import("./PublicSite")) },
  title: (route, _files, t) => route.startsWith("/sites/preview/") ? t("sites.previewTitle") : undefined,
  kinds: [{
    id: SITE_KIND, label: "Site", plural: "Sites", title: "Untitled site", color: "#5069ca", icon: SitesMark, frame: "sheet",
    View: lazy(() => import("./Editor")), Miniature: SiteMiniature, SavedCover: lazy(() => import("./SiteCover")),
    templates: [
      { id: "growth", name: "Audience growth", subtitle: "Dashboard" },
      { id: "revenue", name: "Revenue report", subtitle: "Dashboard" },
      { id: "studio", name: "Architecture studio", subtitle: "Business" },
      { id: "folio", name: "Photography portfolio", subtitle: "Personal" },
      { id: "hub", name: "Company home", subtitle: "Work" },
      { id: "services", name: "Employee services", subtitle: "Intranet" },
      { id: "negative", name: "Photo journal", subtitle: "Personal" },
      { id: "lightbox", name: "Artist gallery", subtitle: "Personal" },
      { id: "type", name: "Design résumé", subtitle: "Personal" },
      { id: "cinema", name: "Film production", subtitle: "Business" },
      { id: "projects", name: "Project index", subtitle: "Business" },
      { id: "advisor", name: "Independent consultant", subtitle: "Personal" },
      { id: "tower", name: "Real estate", subtitle: "Business" },
      { id: "mood", name: "Creative team", subtitle: "Business" },
      { id: "crimson", name: "Brand studio", subtitle: "Business" },
      { id: "puppet", name: "Animation studio", subtitle: "Business" },
      { id: "valley", name: "Climate product", subtitle: "Product" },
      { id: "blueprint", name: "Developer tools", subtitle: "Product" },
      { id: "citrus", name: "Team workspace", subtitle: "Product" },
      { id: "launch", name: "Product launch", subtitle: "Product" },
      { id: "event", name: "Event", subtitle: "Personal" },
      { id: "club", name: "Club", subtitle: "Personal" },
      { id: "project", name: "Project", subtitle: "Work" },
      { id: "team", name: "Team", subtitle: "Work" },
      { id: "help-center", name: "Help center", subtitle: "Work" },
    ],
  }],
  resourceLinks: [
    {
      module: "sites",
      patterns: [
        "#/sites/view/:site/:page",
        "#/sites/view/:site",
        "#/sites/preview/:site/:version",
        "/s/:site",
        "#/sites/:site/:page",
        "#/sites/:site",
      ],
      types: [PUBLISHED_SITE, SITE_PAGE_TYPE],
      patternTypes: {
        "#/sites/view/:site/:page": SITE_PAGE_TYPE,
        "#/sites/view/:site": PUBLISHED_SITE,
        "#/sites/preview/:site/:version": PUBLISHED_SITE,
        "/s/:site": PUBLISHED_SITE,
        "#/sites/:site/:page": SITE_PAGE_TYPE,
        "#/sites/:site": PUBLISHED_SITE,
      },
      idParam: "site",
    },
  ],
};

/** Whether there is a company home for this person to open, and whether they start on it: an answer, never a refusal. */
const companyHome = () => callCapability<CompanyHomeEntry>("sites.home.check");

/**
 * The company home (S4): the Site the organization's administrators designated, at an address of the workspace's own,
 * `#/company`, with the workspace's header and navigation around its published release. It has a place in the launcher
 * for the people in its audience, and they start on it when they arrive without naming a page, as after signing in,
 * unless the organization turned that off or nothing is published yet.
 */
export const company: AppManifest = {
  id: COMPANY_HOME.slice(2),
  name: "Company home",
  messages: "sites",
  service: "sites",
  color: "#1a73e8",
  icon: Building,
  Page: lazy(() => import("./Company")),
  offered: () => companyHome().then((home) => home.open, () => false),
  landing: () => companyHome().then((home) => home.open && home.published && home.landing ? COMPANY_HOME : undefined, () => undefined),
};
