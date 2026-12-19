import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import type { ClusterRole, ClusterView, NodeView, TokenView } from "@open-workspace/core/cluster";
import { clusterRoles, holdsStores } from "@open-workspace/core/cluster";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./regions.css";
import "./cluster.css";

/*
 * Account › Cluster (N2; docs/design/cluster.md, sections 8 and 9), for the deployment's administrators: the machines
 * of the roster with their roles, address, version, state, load and last heartbeat; removing one while it runs; and
 * the tokens machines join with, each shown once when it is made. Google's console has no such page: it follows the
 * layout of the console's other pages (docs/ui/admin.md, "Cluster"). Roles that share the stores are offered only when
 * the cluster's stores can be shared, and shown disabled with the reason otherwise.
 */

const EXPIRIES = [60, 24 * 60, 7 * 24 * 60];
const percent = (value: number | undefined) => value === undefined ? "" : `${Math.round(value * 100)}%`;
const when = (at: string | undefined) => at ? displayDateTime(at) : "";

/** Account › Cluster. */
export default function Cluster() {
  const t = useT();
  const [cluster, setCluster] = useState<ClusterView>();
  const [tokens, setTokens] = useState<TokenView[]>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<NodeView>();
  const [making, setMaking] = useState(false);
  const load = useCallback(async () => {
    try {
      const [view, list] = await Promise.all([capability<ClusterView>("workspace.cluster.get"), capability<TokenView[]>("workspace.cluster.token.list")]);
      setCluster(view);
      setTokens(list);
      setFailure("");
    } catch (error) {
      setFailure(errorText(error));
    }
  }, []);
  useEffect(() => {
    void load();
    // The roster changes by itself: heartbeats, machines joining. A look every ten seconds, as often as heartbeats come.
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); await load(); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  const stateOf = (node: NodeView) => node.state === "active" ? (node.reachable ? "running" : "unreachable") : node.state;

  return <>
    <h1>{t("admin.cluster.title")}</h1>
    <p className="ad-lead">{t("admin.cluster.lead")}</p>
    {failure && !removing && !making && <p className="ad-error" role="alert">{failure}</p>}
    {!cluster && !failure && <LoadingBar label={t("admin.loading")}/>}
    {cluster && <>
      <section className="ad-section" aria-labelledby="cl-cluster">
        <h2 id="cl-cluster">{t("admin.cluster.about")}</h2>
        <table className="ad-table rg-facts" aria-labelledby="cl-cluster">
          <tbody>
            <tr><th scope="row">{t("admin.cluster.id")}</th><td><code className="ad-code">{cluster.id}</code></td></tr>
            <tr><th scope="row">{t("admin.cluster.version")}</th><td>{cluster.version}</td></tr>
            <tr><th scope="row">{t("admin.cluster.features")}</th><td><details><summary>{t("admin.cluster.featureCount", { count: cluster.features.length })}</summary>
              <p className="rg-missing">{cluster.features.map((feature) => <code key={feature} className="ad-code">{feature}</code>)}</p></details></td></tr>
            <tr><th scope="row">{t("admin.cluster.fingerprint")}</th><td><code className="ad-code">{cluster.fingerprint}</code></td></tr>
            <tr><th scope="row">{t("admin.cluster.stores")}</th><td><div className="rg-region-cell"><span>{cluster.stores.database}, {cluster.stores.objects}</span>
              <span className={`ad-status${cluster.stores.shared ? "" : " rg-degraded"}`}>{t(cluster.stores.shared ? "admin.cluster.shared" : "admin.cluster.oneMachine")}</span></div></td></tr>
          </tbody>
        </table>
      </section>

      <section className="ad-section" aria-labelledby="cl-nodes">
        <h2 id="cl-nodes">{t("admin.cluster.nodes")}</h2>
        {cluster.nodes.length === 0 ? <p className="ad-message">{t("admin.cluster.noNodes")}</p> : <div className="cl-scroll"><table className="ad-table" aria-labelledby="cl-nodes">
          <thead><tr>
            <th>{t("admin.cluster.name")}</th><th>{t("admin.cluster.roles")}</th><th>{t("admin.cluster.address")}</th><th>{t("admin.cluster.version")}</th>
            <th>{t("admin.cluster.state")}</th><th>{t("admin.cluster.heartbeat")}</th><th>{t("admin.cluster.load")}</th><th><span className="ad-hint">{t("admin.cluster.actions")}</span></th>
          </tr></thead>
          <tbody>{cluster.nodes.map((node) => <tr key={node.id}>
            <td>{node.name}</td>
            <td>{node.roles.join(", ")}</td>
            <td><code className="ad-code">{node.address}</code></td>
            <td>{node.version}</td>
            <td><span className={`ad-status${stateOf(node) === "running" ? "" : stateOf(node) === "removed" ? " refused" : " rg-degraded"}`}>{t(`admin.cluster.state.${stateOf(node)}`)}</span></td>
            <td>{when(node.heartbeatAt)}</td>
            <td>{[node.load.cpu !== undefined && t("admin.cluster.cpu", { value: percent(node.load.cpu) }), node.load.memory !== undefined && t("admin.cluster.memory", { value: percent(node.load.memory) })].filter(Boolean).join(" · ")}</td>
            <td>{(node.state === "active" || node.state === "draining") && <button type="button" className="ad-button" disabled={busy}
              aria-label={t("admin.cluster.removeNamed", { name: node.name })} onClick={() => { setFailure(""); setRemoving(node); }}>{t("admin.cluster.remove")}</button>}</td>
          </tr>)}</tbody>
        </table></div>}
      </section>

      <section className="ad-section" aria-labelledby="cl-tokens">
        <h2 id="cl-tokens">{t("admin.cluster.tokens")}</h2>
        <p className="ad-hint">{t("admin.cluster.tokensHint")}</p>
        <div className="ad-actions">
          <button type="button" className="ad-button primary" disabled={busy} onClick={() => { setFailure(""); setMaking(true); }}>{t("admin.cluster.makeToken")}</button>
        </div>
        {tokens && (tokens.length === 0 ? <p className="ad-message">{t("admin.cluster.noTokens")}</p> : <div className="cl-scroll"><table className="ad-table" aria-labelledby="cl-tokens">
          <thead><tr>
            <th>{t("admin.cluster.roles")}</th><th>{t("admin.cluster.madeBy")}</th><th>{t("admin.cluster.expires")}</th><th>{t("admin.cluster.usesLeft")}</th>
            <th>{t("admin.cluster.state")}</th><th>{t("admin.cluster.note")}</th><th><span className="ad-hint">{t("admin.cluster.actions")}</span></th>
          </tr></thead>
          <tbody>{tokens.map((token) => <tr key={token.id}>
            <td>{token.roles.join(", ")}</td>
            <td><PersonChip id={token.createdBy.id} name={token.createdBy.name} size={22}/></td>
            <td>{when(token.expiresAt)}</td>
            <td>{token.usesLeft}</td>
            <td><span className={`ad-status${token.state === "usable" ? "" : " rg-degraded"}`}>{t(`admin.cluster.token.${token.state}`)}</span></td>
            <td>{token.note ?? ""}</td>
            <td>{token.state === "usable" && <button type="button" className="ad-button" disabled={busy} aria-label={t("admin.cluster.revokeNamed", { roles: token.roles.join(", ") })}
              onClick={() => void act(() => capability("workspace.cluster.token.revoke", { id: token.id }))}>{t("admin.cluster.revoke")}</button>}</td>
          </tr>)}</tbody>
        </table></div>)}
      </section>
    </>}

    {removing && <Dialog title={t("admin.cluster.removeTitle", { name: removing.name })} onClose={() => { if (!busy) setRemoving(undefined); }}>
      <p>{t("admin.cluster.removeNotice")}</p>
      {failure && <p role="alert" className="ad-error">{failure}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setRemoving(undefined)}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy}
          onClick={() => void act(async () => { await capability("workspace.cluster.node.remove", { id: removing.id }); setRemoving(undefined); })}>{t("admin.cluster.remove")}</button>
      </div>
    </Dialog>}
    {making && cluster && <MakeToken shared={cluster.stores.shared} url={location.origin} onClose={() => { setMaking(false); void load(); }}/>}
  </>;
}

function MakeToken({ shared, url, onClose }: { shared: boolean; url: string; onClose(): void }) {
  const t = useT();
  const [roles, setRoles] = useState<ClusterRole[]>([]);
  const [expires, setExpires] = useState(EXPIRIES[0]);
  const [uses, setUses] = useState(1);
  const [note, setNote] = useState("");
  const [made, setMade] = useState<string>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const toggle = (role: ClusterRole) => setRoles((chosen) => chosen.includes(role) ? chosen.filter((entry) => entry !== role) : [...chosen, role]);
  const make = async () => {
    setBusy(true);
    try {
      const answer = await capability<{ token: string }>("workspace.cluster.token.create", { roles, expiresInMinutes: expires, uses, ...(note.trim() ? { note: note.trim() } : {}) });
      setMade(answer.token);
      setFailure("");
    } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  const command = made && `ows join ${url} --token ${made} --roles ${roles.join(",")}`;

  return <Dialog title={t("admin.cluster.makeToken")} onClose={() => { if (!busy) onClose(); }}>
    {!made ? <>
      <fieldset className="cl-roles">
        <legend>{t("admin.cluster.roles")}</legend>
        {clusterRoles.map((role) => {
          const unavailable = holdsStores([role]) && !shared;
          return <label key={role} className="ad-switch">
            <input type="checkbox" aria-label={role} checked={roles.includes(role)} disabled={unavailable} onChange={() => toggle(role)}/>
            <span>{role}</span>{unavailable && <span className="ad-hint"> {t("admin.cluster.needsShared")}</span>}
          </label>;
        })}
      </fieldset>
      <label className="ad-field cl-field">{t("admin.cluster.expiresIn")}
        <SelectControl className="ad-input" value={expires} onChange={(event) => setExpires(Number(event.target.value))}>
          {EXPIRIES.map((minutes) => <option key={minutes} value={minutes}>{t(`admin.cluster.expiry.${minutes}`)}</option>)}
        </SelectControl>
      </label>
      <label className="ad-field cl-field">{t("admin.cluster.uses")}
        <input className="ad-input" type="number" min={1} max={100} value={uses} onChange={(event) => setUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))}/>
      </label>
      <label className="ad-field cl-field">{t("admin.cluster.note")}
        <input className="ad-input" type="text" maxLength={200} value={note} onChange={(event) => setNote(event.target.value)}/>
      </label>
      {failure && <p role="alert" className="ad-error">{failure}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy || roles.length === 0} onClick={() => void make()}>{t("admin.cluster.make")}</button>
      </div>
    </> : <>
      <p>{t("admin.cluster.madeNotice")}</p>
      <label className="ad-field cl-field">{t("admin.cluster.joinCommand")}
        <textarea className="ad-input cl-command" readOnly rows={4} value={command} onFocus={(event) => event.target.select()}/>
      </label>
      <div className="ad-actions">
        <button type="button" className="ad-button" onClick={() => void navigator.clipboard?.writeText(command!)}>{t("admin.cluster.copy")}</button>
        <button type="button" className="ad-button primary" onClick={onClose}>{t("admin.cluster.done")}</button>
      </div>
    </>}
  </Dialog>;
}
