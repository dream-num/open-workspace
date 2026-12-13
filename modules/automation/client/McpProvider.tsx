import { useState } from "react";
import { mcpProviders, SIGNED_IN_ROUTE } from "@open-workspace/automation-contracts/connectors";
import { useT } from "@open-workspace/client-core/i18n";

/** An edited address or a custom server always requires explicit client details. */
export function useMcpRegistration(provider: string, address: string) {
  const t = useT();
  const [manual, setManual] = useState(false);
  const available = mcpProviders.some(item => item.name === provider && item.address === address.trim() && item.registrationOrigin);
  return {
    automatic: available && !manual,
    reset: () => setManual(false),
    choice: available && <label className="fl-conn-check">
      <input type="checkbox" checked={!manual} onChange={event => setManual(!event.target.checked)}/>
      {t("flows.connectors.autoRegister")}
    </label>,
  };
}

export function McpProvider({ value, onSelect }: { value: string; onSelect(name: string, address: string): void }) {
  const t = useT();
  return <label className="fl-conn-field">{t("flows.connectors.provider")}
    <select value={value} onChange={event => {
      const provider = mcpProviders.find(item => item.name === event.target.value);
      onSelect(provider?.name ?? "", provider?.address ?? "");
    }}>
      <option value="">{t("flows.connectors.customServer")}</option>
      {mcpProviders.map(provider => <option key={provider.name}>{provider.name}</option>)}
    </select>
  </label>;
}

export function RedirectUri() {
  const t = useT();
  return <label className="fl-conn-field">{t("flows.connectors.redirectUri")}
    <input readOnly value={window.location.origin + SIGNED_IN_ROUTE} onFocus={event => event.target.select()}/>
  </label>;
}
