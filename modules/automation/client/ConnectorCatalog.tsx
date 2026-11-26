// Both connector kinds share one catalog so administrators can filter and manage them by the same state and audience.
import { useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import type { ConnectorAudience, ConnectorView } from "@open-workspace/automation-contracts/connectors";
import { useT } from "@open-workspace/client-core/i18n";
import { ChevronDown, Search } from "@open-workspace/client-core/ui/icons";

export const catalogHref = "#/admin/p/automation.connectors";
export const connectorHref = (id: string) => catalogHref + "/" + encodeURIComponent(id);

export function audienceKind(audience: ConnectorAudience) {
  if (audience.everyone) return "everyone";
  return audience.people.length || audience.groups.length ? "chosen" : "nobody";
}

function stateOf(connector: ConnectorView) {
  if (!connector.enabled) return "off";
  if (connector.review === "changed") return "changedCard";
  if (connector.review === "waiting") return "waiting";
  if (connector.health?.ok === false) return "failing";
  return "allowed";
}

const labels = {
  agent: "flows.connectors.agent", mcp: "flows.connectors.mcp", everyone: "flows.connections.everyone",
  chosen: "flows.connectors.chosen", nobody: "flows.connectors.nobody", off: "flows.editor.off",
  waiting: "flows.connectors.waiting", allowed: "flows.connectors.allowed", changedCard: "flows.connectors.changedCard",
  failing: "flows.connections.failing",
} as const;

export function AudienceLabel({ audience }: { audience: ConnectorAudience }) {
  const t = useT();
  return audienceKind(audience) === "chosen"
    ? t("flows.connections.some", { people: String(audience.people.length), groups: String(audience.groups.length) })
    : t(labels[audienceKind(audience)]);
}

export function ConnectorState({ connector }: { connector: ConnectorView }) {
  const t = useT();
  const state = stateOf(connector);
  return <span className="cn-status" data-state={state}>{t(labels[state])}</span>;
}

function Filter({ title, options, value, onChange }: { title: string; options: (keyof typeof labels)[]; value: string; onChange: (value: string) => void }) {
  const t = useT();
  return <select className="cn-filter" aria-label={title} value={value} onChange={(event) => onChange(event.target.value)}>
    <option value="">{title}</option>
    {options.map((key) => <option key={key} value={key}>{t(labels[key])}</option>)}
  </select>;
}

export function ConnectorCatalog({ connectors, tools, turn }: {
  connectors: ConnectorView[]; tools: (connector: ConnectorView) => ReactNode; turn: (connector: ConnectorView, enabled: boolean) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [audience, setAudience] = useState("");
  const [state, setState] = useState("");
  const words = query.trim().toLowerCase();
  const rows = connectors.filter((c) => (!kind || kind === c.kind) && (!audience || audience === audienceKind(c.audience))
    && (!state || state === stateOf(c)) && (c.name.toLowerCase().includes(words) || c.address.toLowerCase().includes(words)));
  return <>
    <label className="cn-search"><Search size={22}/><input type="search" aria-label={t("flows.connectors.search")} placeholder={t("flows.connectors.search")}
      value={query} onChange={(event) => setQuery(event.target.value)}/></label>
    <div className="cn-filters">
      <Filter title={t("flows.connectors.kind")} options={["agent", "mcp"]} value={kind} onChange={setKind}/>
      <Filter title={t("flows.connectors.audience")} options={["everyone", "chosen", "nobody"]} value={audience} onChange={setAudience}/>
      <Filter title={t("flows.connectors.state")} options={["allowed", "waiting", "changedCard", "off", "failing"]} value={state} onChange={setState}/>
    </div>
    {!rows.length ? <p className="ad-message">{t(connectors.length ? "flows.connectors.noMatches" : "flows.connectors.none")}</p>
      : <div className="cn-table-scroll"><table className="cn-catalog-table" aria-label={t("flows.connectors.connectors")}>
        <thead><tr>{["flows.mine.name", "flows.connectors.kind", "flows.connectors.addressColumn", "flows.connectors.audience", "flows.connectors.places", "flows.connectors.state", "flows.admin.actions"].map((key) => <th key={key} scope="col">{t(key)}</th>)}</tr></thead>
        <tbody>{rows.map((c) => <tr key={c.id}>
          <td><a href={connectorHref(c.id)}>{c.name}</a>
            {c.kind === "mcp" && <><span className="fl-conn-sub">{t(`flows.connectors.signInKind.${c.signIn.kind}`)}</span>
              {c.operations.filter((op) => op.state === "allowed").map((op) => <code className="fl-conn-sub" key={op.name}>{op.name}</code>)}
              {c.waiting > 0 && <span className="fl-conn-sub">{t("flows.connectors.waitingCount", { count: String(c.waiting) })}</span>}</>}
          </td>
          <td>{t(labels[c.kind])}</td><td><span className="cn-address" title={c.address}>{c.address}</span></td>
          <td><AudienceLabel audience={c.audience}/></td><td>{t(c.audience.places.includes("chat") ? "flows.connectors.chat" : "flows.connectors.noPlaces")}</td>
          <td><ConnectorState connector={c}/>{c.review === "changed" && <small className="fl-conn-sub">{t("flows.connectors.heldReason")}</small>}
            {c.health?.ok === false && <small className="fl-conn-sub">{c.health.message}</small>}</td>
          <td><Menu.Root><Menu.Trigger className="cn-menu-trigger">{t("flows.admin.actions")} <ChevronDown size={16}/></Menu.Trigger>
            <Menu.Portal><Menu.Positioner className="cn-menu-layer" align="end"><Menu.Popup className="cn-menu">
              <Menu.Item onClick={() => { location.hash = connectorHref(c.id) + "/audience/list"; }}>{t("flows.connectors.changeAudience")}</Menu.Item>
              <Menu.Item onClick={() => { location.hash = connectorHref(c.id); }}>{t("flows.connectors.details")}</Menu.Item>
              <Menu.Separator/><Menu.Item onClick={() => turn(c, !c.enabled)}>{t(c.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}</Menu.Item>
            </Menu.Popup></Menu.Positioner></Menu.Portal></Menu.Root>
            {c.kind === "mcp" && <div className="cn-mcp-actions">{tools(c)}</div>}
          </td>
        </tr>)}</tbody>
      </table></div>}
  </>;
}
