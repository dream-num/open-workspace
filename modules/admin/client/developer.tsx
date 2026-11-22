import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { API, routes } from "@open-workspace/core/api";
import type { CatalogEntry, Channel } from "@open-workspace/core/capability";
import type { DeliveryView, SubscriptionView } from "@open-workspace/core/subscription";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";

/*
 * Apps › Developers (X5, AGF-010): what programs and agents have here. The catalog of capabilities, each with the ways
 * in it is served on or why not and whether it can run now; the catalog of events with their data's schemas; the apps
 * the organization's people gave access, with how many and the organization's word on each; and the subscriptions,
 * each with its log of deliveries, a test delivery, and pausing and resuming. Every list is a capability the page
 * calls as the administrator, the same ones programs call.
 */

interface EventType { type: string; module: string; version: number; description: string; resource?: string; data: object; on: boolean }
interface Client { id: string; name: string; uri?: string; policy?: "trusted" | "blocked"; people: number; registeredAt: number }
type Tab = "capabilities" | "events" | "apps" | "subscriptions";
const tabs: Tab[] = ["capabilities", "events", "apps", "subscriptions"];
const channels: Channel[] = ["http", "mcp", "cli", "automation"];

function useWhen() {
  const locale = useLocale();
  return (time: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
}

/** A schema, as a program would read it. */
const Schema = ({ value }: { value: unknown }) => <pre className="ad-schema">{JSON.stringify(value, null, 2)}</pre>;

function Capabilities() {
  const t = useT();
  const [catalog, setCatalog] = useState<CatalogEntry[]>();
  const [failure, setFailure] = useState("");
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<string>();
  useEffect(() => {
    fetch(routes.capabilities, { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(async (response) => { if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message ?? response.statusText); return response.json() as Promise<CatalogEntry[]>; })
      .then(setCatalog, (error: unknown) => setFailure(errorText(error)));
  }, []);
  const shown = useMemo(() => (catalog ?? []).filter((entry) => !filter.trim() || `${entry.id} ${entry.description}`.toLowerCase().includes(filter.trim().toLowerCase())), [catalog, filter]);
  return <>
    <p className="ad-lead">{t("admin.developer.capabilitiesLead")}</p>
    <div className="ad-filters">
      <input className="ad-input" aria-label={t("admin.developer.filterCapabilities")} placeholder={t("admin.developer.filterCapabilities")} value={filter} onChange={(event) => setFilter(event.target.value)}/>
      <a className="ad-button ad-link" href={`${API}/openapi.json`} target="_blank" rel="noreferrer">{t("admin.developer.openApi")}</a>
    </div>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!catalog && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {catalog && <table className="ad-table" aria-label={t("admin.developer.capabilities")}>
      <thead><tr><th>{t("admin.developer.capability")}</th><th>{t("admin.developer.kind")}</th>{channels.map((channel) => <th key={channel}>{t(`admin.channel.${channel}`)}</th>)}<th>{t("admin.overview.status")}</th></tr></thead>
      <tbody>{shown.map((entry) => <CapabilityRow key={entry.id} entry={entry} open={open === entry.id} onToggle={() => setOpen(open === entry.id ? undefined : entry.id)}/>)}</tbody>
    </table>}
  </>;
}

function CapabilityRow({ entry, open, onToggle }: { entry: CatalogEntry; open: boolean; onToggle: () => void }) {
  const t = useT();
  const ready = entry.availability.state === "ready";
  return <>
    <tr className={open ? "ad-open" : undefined}>
      <td><button type="button" className="ad-disclose" aria-expanded={open} onClick={onToggle}><code className="ad-code">{entry.id}</code></button></td>
      <td>{t(entry.kind === "query" ? "admin.developer.query" : "admin.developer.command")}</td>
      {channels.map((channel) => entry.channels.includes(channel)
        ? <td key={channel}><span className="ad-status" aria-label={t("admin.developer.servedOn", { channel: t(`admin.channel.${channel}`) })}>✓</span></td>
        : <td key={channel}><span className="ad-status off" title={entry.leftOut?.[channel]} aria-label={t("admin.developer.leftOutOf", { channel: t(`admin.channel.${channel}`), reason: entry.leftOut?.[channel] ?? "" })}>—</span></td>)}
      <td>{ready ? <span className="ad-status">{t("admin.developer.ready")}</span> : <span className="ad-status refused" title={entry.availability.reason}>{t(`admin.developer.state.${entry.availability.state}`)}</span>}</td>
    </tr>
    {open && <tr className="ad-detail"><td colSpan={7}>
      <p>{entry.description}</p>
      {!ready && entry.availability.reason && <p className="ad-hint">{entry.availability.reason}</p>}
      <dl className="ad-facts">
        <dt>{t("admin.developer.effect")}</dt><dd>{t(`admin.developer.effect.${entry.effect}`)}{entry.idempotent ? ` · ${t("admin.developer.idempotent")}` : ""}</dd>
        <dt>{t("admin.developer.scopes")}</dt><dd>{entry.requires.scopes.join(", ")}</dd>
        {Object.entries(entry.leftOut ?? {}).map(([channel, reason]) => <div key={channel} className="ad-fact"><dt>{t("admin.developer.notOn", { channel: t(`admin.channel.${channel}`) })}</dt><dd>{reason}</dd></div>)}
      </dl>
      <div className="ad-schemas">
        <section><h3>{t("admin.developer.input")}</h3><Schema value={entry.input}/></section>
        <section><h3>{t("admin.developer.output")}</h3><Schema value={entry.output}/></section>
      </div>
    </td></tr>}
  </>;
}

function Events() {
  const t = useT();
  const [events, setEvents] = useState<EventType[]>();
  const [failure, setFailure] = useState("");
  const [open, setOpen] = useState<string>();
  useEffect(() => { capability<EventType[]>("workspace.eventtype.list", {}).then(setEvents, (error: unknown) => setFailure(errorText(error))); }, []);
  return <>
    <p className="ad-lead">{t("admin.developer.eventsLead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!events && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {events && <table className="ad-table" aria-label={t("admin.developer.events")}>
      <thead><tr><th>{t("admin.developer.eventType")}</th><th>{t("admin.developer.version")}</th><th>{t("admin.developer.what")}</th><th>{t("admin.overview.status")}</th></tr></thead>
      <tbody>{events.map((event) => <Fragment key={event.type}>
        <tr>
          <td><button type="button" className="ad-disclose" aria-expanded={open === event.type} onClick={() => setOpen(open === event.type ? undefined : event.type)}><code className="ad-code">{event.type}</code></button></td>
          <td>{event.version}</td>
          <td>{event.description}</td>
          <td>{event.on ? <span className="ad-status">{t("admin.developer.on")}</span> : <span className="ad-status refused">{t("admin.developer.off")}</span>}</td>
        </tr>
        {open === event.type && <tr className="ad-detail"><td colSpan={4}><h3>{t("admin.developer.data")}</h3><Schema value={event.data}/></td></tr>}
      </Fragment>)}</tbody>
    </table>}
  </>;
}

function Apps() {
  const t = useT();
  const when = useWhen();
  const withAccounts = Boolean(useSession()?.methods.some((method) => method.start));
  const [clients, setClients] = useState<Client[]>();
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[]>([]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!withAccounts) return;
    capability<Client[]>("identity.client.list").then(setClients, (error: unknown) => setFailure(errorText(error)));
    capability<SubscriptionView[]>("workspace.subscription.list", { limit: 200 }).then(setSubscriptions, () => undefined);
  }, [withAccounts]);
  if (!withAccounts) return <p className="ad-message">{t("admin.developer.noAccounts")}</p>;
  return <>
    <p className="ad-lead">{t("admin.developer.appsLead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {clients && !clients.length && <p className="ad-message">{t("admin.developer.noApps")}</p>}
    {clients && clients.length > 0 && <table className="ad-table" aria-label={t("admin.developer.apps")}>
      <thead><tr><th>{t("admin.developer.app")}</th><th>{t("admin.developer.people")}</th><th>{t("admin.developer.subscriptionsOf")}</th><th>{t("admin.developer.policy")}</th><th>{t("admin.developer.registered")}</th></tr></thead>
      <tbody>{clients.map((client) => <tr key={client.id}>
        <td><strong>{client.name}</strong>{client.uri && <><br/><span className="ad-hint">{new URL(client.uri).host}</span></>}</td>
        <td>{client.people}</td>
        <td>{subscriptions.filter((subscription) => subscription.owner.app?.client === client.id).length}</td>
        <td>{client.policy ? t(`admin.developer.policy.${client.policy}`) : t("admin.developer.policy.none")}</td>
        <td>{when(client.registeredAt)}</td>
      </tr>)}</tbody>
    </table>}
    <p className="ad-hint"><a href="#/admin/p/security.apps">{t("admin.developer.manageApps")}</a></p>
  </>;
}

function Subscriptions() {
  const t = useT();
  const when = useWhen();
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[]>();
  const [deliveries, setDeliveries] = useState<DeliveryView[]>();
  const [open, setOpen] = useState<string>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => capability<SubscriptionView[]>("workspace.subscription.list", { limit: 200 }).then(setSubscriptions, (error: unknown) => setFailure(errorText(error))), []);
  const deliveriesOf = useCallback((id: string) => capability<DeliveryView[]>("workspace.delivery.list", { subscription: id, limit: 50 }).then(setDeliveries, (error: unknown) => setFailure(errorText(error))), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setDeliveries(undefined); if (open) void deliveriesOf(open); }, [open, deliveriesOf]);
  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setFailure("");
    try {
      await work();
      await load();
      if (open) await deliveriesOf(open);
    } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  }
  const selected = subscriptions?.find((subscription) => subscription.id === open);
  return <>
    <p className="ad-lead">{t("admin.developer.subscriptionsLead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!subscriptions && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {subscriptions && !subscriptions.length && <p className="ad-message">{t("admin.developer.noSubscriptions")}</p>}
    {subscriptions && subscriptions.length > 0 && <table className="ad-table" aria-label={t("admin.developer.subscriptions")}>
      <thead><tr><th>{t("admin.developer.address")}</th><th>{t("admin.developer.types")}</th><th>{t("admin.developer.owner")}</th><th>{t("admin.overview.status")}</th><th>{t("admin.developer.lastDelivery")}</th></tr></thead>
      <tbody>{subscriptions.map((subscription) => <tr key={subscription.id} className={open === subscription.id ? "ad-open" : undefined}>
        <td><button type="button" className="ad-disclose" aria-expanded={open === subscription.id} onClick={() => setOpen(open === subscription.id ? undefined : subscription.id)}>
          <code className="ad-code">{subscription.address}</code></button>{subscription.description && <><br/><span className="ad-hint">{subscription.description}</span></>}</td>
        <td>{subscription.types.map((type) => <code key={type} className="ad-code ad-chip">{type}</code>)}</td>
        <td>{subscription.owner.app ? t("admin.developer.byApp", { person: subscription.owner.user.name, app: subscription.owner.app.name }) : subscription.owner.user.name}</td>
        <td><span className={`ad-status${subscription.state === "active" ? "" : " refused"}`} title={subscription.paused?.message}>{t(`admin.developer.subscriptionState.${subscription.state}`)}</span></td>
        <td>{subscription.deliveredAt ? when(subscription.deliveredAt) : "—"}</td>
      </tr>)}</tbody>
    </table>}
    {selected && <section className="ad-section ad-deliveries" aria-label={t("admin.developer.deliveriesOf", { address: selected.address })}>
      <h2>{t("admin.developer.deliveries")}</h2>
      {selected.paused && <p className="ad-hint">{selected.paused.message}</p>}
      <div className="ad-actions">
        {selected.state === "active" && <button type="button" className="ad-button" disabled={busy} onClick={() => void act(() => capability("workspace.subscription.update", { id: selected.id, state: "paused" }))}>{t("admin.developer.pause")}</button>}
        {selected.state === "paused" && <button type="button" className="ad-button" disabled={busy} onClick={() => void act(() => capability("workspace.subscription.update", { id: selected.id, state: "active" }))}>{t("admin.developer.resume")}</button>}
        <button type="button" className="ad-button" disabled={busy || selected.state === "ended"} onClick={() => void act(() => capability("workspace.subscription.test", { id: selected.id }))}>{t("admin.developer.test")}</button>
        <button type="button" className="ad-button" disabled={busy} onClick={() => void deliveriesOf(selected.id)}>{t("admin.developer.refresh")}</button>
      </div>
      {!deliveries && <p className="ad-message" role="status">{t("admin.loading")}</p>}
      {deliveries && !deliveries.length && <p className="ad-message">{t("admin.developer.noDeliveries")}</p>}
      {deliveries && deliveries.length > 0 && <table className="ad-table" aria-label={t("admin.developer.deliveries")}>
        <thead><tr><th>{t("admin.developer.when")}</th><th>{t("admin.developer.eventType")}</th><th>{t("admin.developer.attempt")}</th><th>{t("admin.developer.outcome")}</th><th>{t("admin.developer.answer")}</th></tr></thead>
        <tbody>{deliveries.map((delivery) => <tr key={delivery.id}>
          <td>{when(delivery.at)}</td>
          <td><code className="ad-code">{delivery.type}</code>{delivery.test && <span className="ad-status">{t("admin.developer.testDelivery")}</span>}</td>
          <td>{delivery.attempt}</td>
          <td><span className={`ad-status${delivery.outcome === "delivered" ? "" : " refused"}`}>{t(`admin.developer.outcome.${delivery.outcome}`)}</span></td>
          <td>{delivery.status ? `HTTP ${delivery.status}` : delivery.error ?? "—"} · {t("admin.developer.took", { ms: Math.round(delivery.durationMs) })}</td>
        </tr>)}</tbody>
      </table>}
    </section>}
  </>;
}

/** Apps › Developers: the catalogs, the apps and the subscriptions, a tab each. */
export default function Developer() {
  const t = useT();
  const [tab, setTab] = useState<Tab>("capabilities");
  return <>
    <h1>{t("admin.developer.title")}</h1>
    <p className="ad-lead">{t("admin.developer.lead")}</p>
    <div className="ad-tabs" role="tablist" aria-label={t("admin.developer.title")}>
      {tabs.map((each) => <button key={each} type="button" role="tab" id={`dev-tab-${each}`} aria-selected={tab === each} aria-controls={`dev-panel-${each}`} className={tab === each ? "selected" : undefined} onClick={() => setTab(each)}>
        {t(`admin.developer.${each}`)}
      </button>)}
    </div>
    <div role="tabpanel" id={`dev-panel-${tab}`} aria-labelledby={`dev-tab-${tab}`}>
      {tab === "capabilities" && <Capabilities/>}
      {tab === "events" && <Events/>}
      {tab === "apps" && <Apps/>}
      {tab === "subscriptions" && <Subscriptions/>}
    </div>
  </>;
}
