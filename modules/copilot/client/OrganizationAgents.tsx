import { useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { agentPersonaIds, firstFace, type AgentPersona } from "@open-workspace/core/agent-face";
import { sharedAgentCapabilities, type SharedAgent } from "@open-workspace/core/service-account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { FaceControls } from "./FaceControls";

interface Space { id: string; name: string }

export function OrganizationAgents() {
  const t = useT();
  const [accounts, setAccounts] = useState<SharedAgent[]>([]);
  const [editing, setEditing] = useState<SharedAgent>();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let here = true;
    void callCapability<{ accounts: SharedAgent[] }>(sharedAgentCapabilities.list.id).then(found => {
      if (here) { setAccounts(found.accounts.filter(entry => entry.canManage)); setError(""); }
    }, failure => { if (here) setError(errorText(failure)); });
    return () => { here = false; };
  }, [reload]);
  return <section className="ad-section" aria-labelledby="cp-organization-agents">
    <h2 id="cp-organization-agents">{t("copilot.organizationAgents.title")}</h2>
    <a href="#/agents/shared">{t("copilot.organizationAgents.manage")}</a>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {saved && <p role="status">{t("copilot.agent.saved")}</p>}
    {editing ? <Editor key={editing.id} account={editing} close={(updated) => {
      setEditing(undefined); setSaved(updated); setReload(value => value + 1);
    }}/> : <label className="cp-field cp-org-agent-picker">{t("copilot.organizationAgents.account")}
      <SelectControl value="" onChange={event => { setEditing(accounts.find(account => account.id === event.target.value)); setSaved(false); }}>
        <option value="">{t("copilot.organizationAgents.select")}</option>
        {accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
      </SelectControl>
    </label>}
  </section>;
}

function Editor({ account, close }: { account: SharedAgent; close(updated: boolean): void }) {
  const t = useT();
  const [name, setName] = useState(account.name);
  const first = firstFace(account.id);
  const [face, setFace] = useState(account.agentProfile?.face ?? first);
  const [persona, setPersona] = useState<AgentPersona>(account.agentProfile?.persona ?? "precise");
  const [home, setHome] = useState(account.agentProfile?.homeSpace ?? "");
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceError, setSpaceError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let here = true;
    void callCapability<Space[]>("chat.conversation.list", { kind: "space" }).then(found => {
      if (here) setSpaces(found);
    }, failure => { if (here) setSpaceError(errorText(failure)); });
    return () => { here = false; };
  }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true); setError("");
    try {
      await callCapability(sharedAgentCapabilities.update.id, { id: account.id, expectedVersion: account.version, name: name.trim(),
        agentProfile: { face, persona, ...(home && { homeSpace: home }) } });
      close(true);
    } catch (failure) { setError(errorText(failure)); setBusy(false); }
  }
  return <form className="cp-organization-profile" onSubmit={save} aria-label={t("copilot.organizationAgents.title")}>
    <AgentAvatar agentId={account.id} agentName={name || account.name} face={face} size={64} still={account.state === "disabled"} owner={{ kind: "organization" }}/>
    <label className="cp-field">{t("copilot.agent.name")}<input value={name} maxLength={100} required disabled={busy} onChange={event => setName(event.target.value)}/></label>
    <label className="cp-field">{t("copilot.agent.persona")}<SelectControl value={persona} disabled={busy} onChange={event => setPersona(event.target.value as AgentPersona)}>
      {agentPersonaIds.map(value => <option key={value} value={value}>{t(`copilot.persona.${value}`)}</option>)}
    </SelectControl></label>
    <FaceControls face={face} first={first} onChange={setFace} disabled={busy}/>
    <label className="cp-field">{t("copilot.organizationAgents.home")}<SelectControl value={home} disabled={busy} onChange={event => setHome(event.target.value)}>
      <option value="">{t("copilot.organizationAgents.noHome")}</option>
      {home && !spaces.some(space => space.id === home) && <option value={home}>{t("copilot.organizationAgents.unavailable")}</option>}
      {spaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
    </SelectControl></label>
    <p>{t("copilot.organizationAgents.homeHint")}</p>
    {spaceError && <p className="ad-error" role="alert">{spaceError}</p>}
    {error && <p className="ad-error" role="alert">{error}</p>}
    <div className="cp-face-actions">
      <button className="ad-button primary" disabled={busy || !name.trim()}>{t("copilot.agent.save")}</button>
      <button className="ad-button" type="button" disabled={busy} onClick={() => close(false)}>{t("copilot.organizationAgents.cancel")}</button>
    </div>
  </form>;
}
