import { useEffect, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { COPILOT_FEATURE } from "@open-workspace/copilot-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { Conversation } from "./Conversation";
import { createConversationStore } from "./store";
import "./copilot.css";

interface Model { connection: string; model: string }
interface Feature {
  id: string; enabled: boolean; version: number; withheld: boolean;
  availability: { state: string; reason?: string };
  uses: { id: string; enabled: boolean; proposal?: Model }[];
}

/** The same administrator can leave the tab and return from Admin while their run continues. */
let current: { scope: string; store: ReturnType<typeof createConversationStore> } | undefined;
function storeFor(scope: string) {
  if (current?.scope !== scope) current = { scope, store: createConversationStore("setup") };
  return current.store;
}

export default function SetupHelp() {
  const t = useT();
  const scope = sessionScope(useSession());
  const [feature, setFeature] = useState<Feature | null>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let here = true;
    setFeature(undefined);
    setFailure("");
    if (scope) void callCapability<{ features: Feature[] }>("models.feature.list", {}).then(({ features }) => {
      if (here) setFeature(features.find(item => item.id === COPILOT_FEATURE) ?? null);
    }, error => { if (here) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { here = false; };
  }, [scope, reload]);

  const uses = feature?.uses.filter(use => use.enabled) ?? [];
  const ready = Boolean(feature && !feature.withheld && uses.length && uses.every(use => use.proposal));
  async function enable() {
    if (!feature || !ready) return;
    setBusy(true);
    setFailure("");
    try {
      await callCapability("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: uses.map(use => ({ use: use.id, model: use.proposal })) });
      setReload(count => count + 1);
    } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <section className="setup-step cp-setup-help">
    <h1>{t("copilot.admin.copilot.setup.name")}</h1>
    {feature?.enabled && scope ? <Conversation setupStore={storeFor(scope)}/> : <>
      {feature === undefined && !failure && <p role="status">{t("copilot.loading")}</p>}
      {feature !== undefined && (ready ? <>
        <p>{t("copilot.setup.help.enableAbout", { model: uses.map(use => use.proposal!.model).join(", ") })}</p>
        <button type="button" className="primary" disabled={busy} onClick={() => void enable()}>{t("copilot.setup.help.enable")}</button>
      </> : <p>{feature?.availability.reason ?? t("copilot.setup.help.missing")} <a href="#/admin/p/models.ai">{t("copilot.setup.help.models")}</a></p>)}
    </>}
    {failure && <p role="alert">{failure}</p>}
  </section>;
}
