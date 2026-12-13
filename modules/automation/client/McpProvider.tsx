import { SIGNED_IN_ROUTE } from "@open-workspace/automation-contracts/connectors";
import { useT } from "@open-workspace/client-core/i18n";

// Only addresses are shared. Each deployment registers its own OAuth client.
const providers = [
  { name: "GitHub", address: "https://api.githubcopilot.com/mcp/" },
  { name: "Salesforce", address: "https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads" },
  { name: "HubSpot", address: "https://mcp.hubspot.com" },
];

export function McpProvider({ value, onSelect }: { value: string; onSelect(name: string, address: string): void }) {
  const t = useT();
  return <label className="fl-conn-field">{t("flows.connectors.provider")}
    <select value={value} onChange={event => {
      const provider = providers.find(item => item.name === event.target.value);
      onSelect(provider?.name ?? "", provider?.address ?? "");
    }}>
      <option value="">{t("flows.connectors.customServer")}</option>
      {providers.map(provider => <option key={provider.name}>{provider.name}</option>)}
    </select>
  </label>;
}

export function RedirectUri() {
  const t = useT();
  return <label className="fl-conn-field">{t("flows.connectors.redirectUri")}
    <input readOnly value={window.location.origin + SIGNED_IN_ROUTE} onFocus={event => event.target.select()}/>
  </label>;
}
