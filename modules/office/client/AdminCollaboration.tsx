import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";

/*
 * Admin › Apps › Office import and export (N4; docs/design/cluster.md, section 6): one row of the console's settings
 * that says how the editors' collaboration runs from the machine that answers, through `exchange.collaboration.get`,
 * the capability a program reads it with. With machines that share a bus and a Univer license for one node, the SDK
 * refuses its pub/sub and the free tier's limits apply: the row says so and how to set a license for several nodes.
 * Nothing here changes the license, which stays on the machines (`open-workspace license set`).
 */

interface Nodes { mode: "one" | "several" | "refused"; nodesLimit: number | null; nodesStatus: string }

export default function AdminCollaboration() {
  const t = useT();
  const [nodes, setNodes] = useState<Nodes>();
  const [error, setError] = useState("");
  useEffect(() => { void callCapability<Nodes>("exchange.collaboration.get").then(setNodes, (failure) => setError(errorText(failure))); }, []);
  const state = !nodes ? "" : t(`office.admin.collaboration.${nodes.mode}`);
  const limit = !nodes ? "" : nodes.nodesLimit === null ? t("office.admin.collaboration.noLimit") : t("office.admin.collaboration.limit", { count: nodes.nodesLimit });
  return <>
    <h1>{t("office.admin.title")}</h1>
    <p className="ad-lead">{t("office.admin.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {!nodes && !error && <p role="status">{t("office.admin.loading")}</p>}
    {nodes && <section className="ad-setting" aria-labelledby="office-admin-collaboration">
      <div className="ad-setting-head">
        <h3 id="office-admin-collaboration">{t("office.admin.collaboration.title")}</h3>
        <p>{t("office.admin.collaboration.hint")}</p>
      </div>
      <div className="ad-setting-body">
        <div className="ad-value"><span className={`ad-status${nodes.mode === "refused" ? " refused" : nodes.mode === "one" ? " not_loaded" : ""}`}>{state}</span></div>
        <p className="ad-hint">{t(`office.admin.collaboration.${nodes.mode}Hint`)}</p>
        <p className="ad-hint">{limit}</p>
        {nodes.mode === "several" && nodes.nodesStatus !== "normal" && <p className="ad-error" role="alert">{t("office.admin.collaboration.beyond", { status: nodes.nodesStatus })}</p>}
      </div>
    </section>}
  </>;
}
