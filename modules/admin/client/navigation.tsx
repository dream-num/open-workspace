import { useEffect, useRef, useState, type ReactNode } from "react";
import { administers } from "@open-workspace/core/organization";
import { switchWorkspace, useSession } from "@open-workspace/client-core/account";
import { adminPages, adminSections, type AdminSection } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Building, ChartColumn, ChevronDown, DollarSign, House, LayoutGrid, Link, Monitor, Settings, ShieldCheck, Users } from "@open-workspace/client-core/ui/icons";
import { sectionName, type Entry } from "./console";

const icons = {
  directory: Users, devices: Monitor, apps: LayoutGrid, connections: Link,
  security: ShieldCheck, reporting: ChartColumn, billing: DollarSign, account: Settings,
};

// Group only the long sections. Unrecognized contributions stay in their registered section.
const appGroups = {
  collaboration: ["mail", "calendar", "contacts", "outbound", "chat", "notifications", "todos"],
  documents: ["drive", "files", "office", "exchange", "features", "sites", "forms", "nextcloud"],
  meetings: ["rtc", "meet", "minutes", "recording", "transcription", "translation"],
  intelligence: ["models", "copilot", "knowledge"],
  automation: ["automation", "projects"],
  services: ["identity", "admin", "organization", "authorization"],
};
function navigationGroup(entry: Entry) {
  const [module, page] = entry.id.split(".");
  if (entry.section === "apps") {
    return Object.entries(appGroups).find(([, modules]) => modules.includes(module))?.[0];
  }
  if (entry.section === "security") {
    if (module === "identity") return page === "transport" ? "protection" : "signIn";
    if (module === "drive" || ["console.retention", "console.dataExport", "console.dataImport"].includes(entry.id)) return "protection";
    if (["authorization", "organization", "security"].includes(module) || entry.id === "console.access") return "access";
  }
}

const organizationsLink = "#/admin/p/organization.organizations";

export function OrganizationSwitcher() {
  const t = useT();
  const session = useSession();
  const current = session?.principal?.workspace;
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState(false);
  if (!current) return null;
  const deployment = session.principal?.scopes.includes("admin");
  const others = (session.workspaces ?? []).filter(org => org.id !== current.id && (deployment || administers(org.role)));
  const manage = deployment && adminPages().some(page => `#/admin/p/${page.id}` === organizationsLink);
  const label = deployment ? "admin.scope.deployment" : administers(current.role) ? "admin.scope.organization" : "admin.scope.delegated";
  const identity = <>
    <Building size={20}/>
    <span className="ad-org-name"><strong dir="auto">{current.name}</strong><small>{t(label)}</small></span>
  </>;
  if (!others.length && !manage) return <div className="ad-org ad-org-current">{identity}</div>;

  async function change(id: string) {
    setPending(id);
    setFailed(false);
    try {
      await switchWorkspace(id, "#/admin");
    } catch {
      setPending(undefined);
      setFailed(true);
    }
  }

  return <details className="ad-org">
    <summary title={t("workspace.switchOrganization")}>
      {identity}<span className="sr-only">{t("workspace.switchOrganization")}</span><ChevronDown size={18}/>
    </summary>
    <div className="ad-org-choices" role="group" aria-label={t("workspace.switchOrganization")}>
      {pending && <LoadingBar label={t("admin.loading")}/>}
      {others.map(org => <button key={org.id} type="button" disabled={!!pending} onClick={() => void change(org.id)}>
        <span dir="auto">{org.name}</span>
        <small>{t(`workspace.account.role.${org.role}`)}</small>
      </button>)}
      {failed && <p role="alert" className="ad-error">{t("admin.scope.failed")}</p>}
      {manage && <a href={organizationsLink}>{t("admin.scope.manage")}</a>}
    </div>
  </details>;
}

export function NavigationSection({ section, open, children }: {
  section: AdminSection; open?: boolean; children: ReactNode;
}) {
  const Icon = icons[section];
  return <details className="ad-nav-section" name={open === undefined ? undefined : "admin-sections"} open={open ?? true}>
    <summary><h2><Icon size={20}/>{sectionName(section)}</h2><ChevronDown size={18}/></summary>
    {children}
  </details>;
}

interface Pages {
  pages: Entry[];
  name: (entry: Entry) => string;
}

export function Navigation({ pages, name, current, home }: Pages & { current?: Entry; home: boolean }) {
  const t = useT();
  const selected = useRef<HTMLAnchorElement>(null);
  useEffect(() => { selected.current?.scrollIntoView({ block: "nearest" }); }, [current?.id]);
  const link = (entry: Entry) => <a key={entry.id} href={entry.href} ref={entry === current ? selected : undefined}
    className={entry.planned !== undefined ? "planned" : undefined} aria-current={entry === current ? "page" : undefined}>{name(entry)}</a>;
  return <>
    <a href="#/admin" aria-current={home ? "page" : undefined}><House size={20} filled={home}/>{t("admin.home")}</a>
    {adminSections.map((section) => {
      const items = pages.filter((entry) => entry.section === section);
      if (!items.length) return null;
      const groups = new Map<string, Entry[]>();
      const direct: Entry[] = [];
      for (const entry of items) {
        const group = navigationGroup(entry);
        if (!group) direct.push(entry);
        else if (groups.has(group)) groups.get(group)!.push(entry);
        else groups.set(group, [entry]);
      }
      return <NavigationSection key={section} section={section} open={current?.section === section}>
        {direct.map(link)}
        {[...groups].map(([group, entries]) =>
          <details key={group} name={`admin-${section}`} className="ad-nav-group" open={!!current && entries.includes(current)}>
            <summary>{t(`admin.nav.${group}`)}<ChevronDown size={18}/></summary>
            {entries.map(link)}
          </details>)}
      </NavigationSection>;
    })}
  </>;
}

export function SectionCard({ section, pages, name, count }: Pages & { section: AdminSection; count: (module: string) => number }) {
  const t = useT();
  const Icon = icons[section];
  const [expanded, setExpanded] = useState(false);
  const preview = 3;
  return <section className="ad-card">
    <h2><Icon size={20}/>{sectionName(section)}</h2>
    <ul>{(expanded ? pages : pages.slice(0, preview)).map((entry) => <li key={entry.id}>
      <a href={entry.href} className={entry.planned !== undefined ? "planned" : undefined}>{name(entry)}</a>
      {!entry.href.startsWith("#/admin/p/") && <span>{t("admin.settingCount", { count: count(entry.href.split("/")[2]) })}</span>}
    </li>)}</ul>
    {pages.length > preview && <button type="button" className="ad-text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t("admin.nav.less") : t("admin.nav.all", { count: pages.length })}<ChevronDown size={18}/>
    </button>}
  </section>;
}
