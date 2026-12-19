import { useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry, Channel } from "@open-workspace/core/capability";
import { administers } from "@open-workspace/core/organization";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { DeveloperApps } from "./developer-apps";
import { DeveloperEvents } from "./developer-events";
import { Subscriptions } from "./developer-subscriptions";
import "./developer.css";

const channels: readonly Channel[] = ["http", "mcp", "cli", "automation"];
const developerAddress = "#/admin/p/console.developers";

function CapabilityDetails({ entry }: { entry: CatalogEntry }) {
  const t = useT();
  return <div className="ad-developer-details">
    <ul aria-label={t("admin.developer.channels")}>
      {channels.map((channel) => <li key={channel}>
        <strong>{t(`admin.channel.${channel}`)}</strong>{" "}
        {entry.channels.includes(channel) ? t("admin.developer.available") : entry.leftOut?.[channel] ?? t("admin.developer.unavailable")}
      </li>)}
    </ul>
    <h3>{t("admin.developer.input")}</h3>
    <pre tabIndex={0} aria-label={t("admin.developer.input")}>{JSON.stringify(entry.input, null, 2)}</pre>
    <h3>{t("admin.developer.output")}</h3>
    <pre tabIndex={0} aria-label={t("admin.developer.output")}>{JSON.stringify(entry.output, null, 2)}</pre>
  </div>;
}

function Catalog() {
  const t = useT();
  const locale = useLocale();
  const [entries, setEntries] = useState<CatalogEntry[]>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  const [opened, setOpened] = useState<string>();
  useEffect(() => {
    const request = new AbortController();
    void fetch(routes.capabilities, { cache: "no-store", signal: request.signal }).then(async (response) => {
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message ?? response.statusText);
      setEntries(await response.json() as CatalogEntry[]);
    }).catch((error: unknown) => { if (!request.signal.aborted) setFailure(errorText(error)); });
    return () => request.abort();
  }, []);

  const search = query.trim().toLocaleLowerCase(locale);
  const matches = entries?.filter((entry) => `${entry.id} ${entry.description}`.toLocaleLowerCase(locale).includes(search))
    .sort((left, right) => left.id.localeCompare(right.id, locale));
  return <section className="ad-section">
    <h2>{t("admin.developer.capabilities")}</h2>
    <div className="ad-filters">
      <input className="ad-input" type="search" aria-label={t("admin.developer.search")} placeholder={t("admin.developer.search")}
        value={query} onChange={(event) => { setQuery(event.target.value); setOpened(undefined); }}/>
    </div>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!entries && !failure && <LoadingBar label={t("admin.loading")}/>}
    {matches && (matches.length ? <div className="ad-developer-scroll">
      <table className="ad-table ad-records ad-developer-catalog" aria-label={t("admin.developer.capabilities")}>
        <thead><tr><th>{t("admin.audit.capability")}</th><th>{t("admin.developer.availability")}</th></tr></thead>
        <tbody>{matches.map((entry) => <tr key={entry.id}>
          <td><details open={opened === entry.id}>
            <summary onClick={(event) => { event.preventDefault(); setOpened((id) => id === entry.id ? undefined : entry.id); }}>
              <code className="ad-code">{entry.id}</code>
            </summary>
            {opened === entry.id && <CapabilityDetails entry={entry}/>}
          </details><p className="ad-hint">{entry.description}</p></td>
          <td><span className={`ad-status${entry.availability.state === "ready" ? "" : " not_loaded"}`}>
            {t(`admin.developer.state.${entry.availability.state}`)}
          </span>{entry.availability.reason && <p className="ad-hint">{entry.availability.reason}</p>}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="ad-message">{t("admin.developer.noCapabilities")}</p>)}
  </section>;
}

export default function Developer({ route }: AdminPageProps) {
  const t = useT();
  const session = useSession();
  const principal = session?.principal;
  const [section, detail] = route.split("/");
  const tabs = ["capabilities", "events", "apps", "subscriptions"];
  const selected = tabs.includes(section) ? section : "capabilities";
  const activeTab = useRef<HTMLAnchorElement>(null);
  useEffect(() => { activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [selected, principal]);
  const workspace = `${principal?.user.id ?? ""}:${principal?.workspace?.id ?? ""}`;
  return <>
    <h1>{t("admin.admin.console.developers.name")}</h1>
    {session === undefined ? <LoadingBar label={t("admin.loading")}/>
      : principal?.kind === "person" && (principal.scopes.includes("admin") || administers(principal.workspace?.role))
        ? <>
          <nav className="ad-developer-nav" aria-label={t("admin.admin.console.developers.name")}>
            {tabs.map(tab => <a key={tab} ref={selected === tab ? activeTab : undefined} href={tab === "capabilities" ? developerAddress : `${developerAddress}/${tab}`}
              aria-current={selected === tab ? "page" : undefined}>{t(`admin.developer.${tab}`)}</a>)}
          </nav>
          {selected === "subscriptions" && <Subscriptions key={workspace} root={`${developerAddress}/subscriptions`} id={detail}/>}
          {selected === "apps" && <DeveloperApps key={workspace} selected={detail} root={`${developerAddress}/apps`} workspace={principal.workspace?.id ?? ""} accounts={Boolean(session?.methods.some(method => method.start))}/>}
          {selected === "events" && <DeveloperEvents key={workspace}/>}
          {selected === "capabilities" && <Catalog key={workspace}/>}
        </>
        : <p className="ad-error" role="alert">{t("admin.notAdministrator")}</p>}
  </>;
}
