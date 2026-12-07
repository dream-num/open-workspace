import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { capability } from "./availability";

interface OfferedConnectionItem {
  id: string;
  name: string;
  kind: string;
  description?: string;
  enabled: boolean;
  operations: { name: string; reads: boolean }[];
}

export function ConnectionsOverview() {
  const t = useT();
  const [connectors, setConnectors] = useState<OfferedConnectionItem[]>([]);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const res = await callCapability<{ connectors: OfferedConnectionItem[] }>(capability("automation.connector.list"), {});
      setConnectors(res.connectors ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return <section className="cp-bp-panel" aria-label={t("copilot.bp29.connectors.title")}>
    <header className="cp-bp-head">
      <div>
        <h2>{t("copilot.bp29.connectors.title")}</h2>
        <p className="cp-note">{t("copilot.bp29.connectors.subtitle")}</p>
      </div>
      <div className="cp-plan-actions">
        <a className="cp-chip" href="#/connections">{t("copilot.bp29.connectors.manageInSettings")}</a>
        <a className="cp-chip" href="#/admin/p/automation.connectors">{t("copilot.bp29.connectors.manageInAdmin")}</a>
      </div>
    </header>

    {error && <p role="alert" className="cp-plan-error">{error}</p>}

    {connectors.length === 0
      ? <p className="cp-note">{t("copilot.bp29.connectors.empty")}</p>
      : <div className="cp-bp-card">
        <h4>{t("copilot.bp29.connectors.list")}</h4>
        <ul className="cp-bp-list">
          {connectors.map((conn) => <li key={conn.id} className="cp-bp-item">
            <div>
              <strong>{conn.name}</strong> <span className="cp-bp-badge">{conn.kind}</span>
              {conn.description && <p className="cp-note">{conn.description}</p>}
            </div>
          </li>)}
        </ul>
      </div>}
  </section>;
}
