import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useCallback, useEffect, useState } from "react";
import { firstFace, randomFace, agentPersonaIds, type AgentPersona } from "@open-workspace/core/agent-face";
import { sharedAgentCapabilities as ops, type SharedAgent, type SharedAgents, type SharedAgentUpdate } from "@open-workspace/core/service-account";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { ArrowLeft, ChevronRight, Plus, RefreshCw } from "@open-workspace/client-core/ui/icons";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { ActivityList, type ReadTasks } from "./AgentActivity";
import "./agents.css";
import "./shared-agents.css";

type Person = { id: string; name: string };
type Change = Omit<SharedAgentUpdate, "id" | "expectedVersion">;
type Save = (patch: Change & { departmentId?: string }) => void;

export default function SharedAgentsPage() {
  const t = useT();
  const scope = sessionScope(useSession());
  return <section className="ad-section"><h1>{t("identity.admin.identity.sharedagents.name")}</h1>
    <SharedAgentPanel key={scope}/>
  </section>;
}

export function SharedAgentPanel({ selected }: { selected?: string }) {
  const t = useT();
  const [data, setData] = useState<SharedAgents>();
  const [editing, setEditing] = useState(selected ?? "");
  const [search, setSearch] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState<"back" | "refresh">();
  const [revision, setRevision] = useState(0);
  useEffect(() => setEditing(selected ?? ""), [selected]);
  useEffect(() => {
    let active = true;
    void callCapability<SharedAgents>(ops.list.id, {}).then(answer => {
      if (active) { setData(answer); setFailure(""); setBusy(false); }
    }, error => {
      if (active) { setData(undefined); setFailure(errorText(error)); setBusy(false); }
    });
    return () => { active = false; };
  }, [revision]);
  const current = data?.accounts.find(entry => entry.id === editing);
  const create = editing === "new";
  const refresh = () => { setBusy(true); setRevision(value => value + 1); };
  const select = (id: string) => { setDirty(false); setFailure(""); setSaved(false); setEditing(id); };
  function navigate(action: "back" | "refresh") {
    if (dirty) return setDiscard(action);
    if (action === "back") select("");
    else refresh();
  }
  async function save(patch: Change & { departmentId?: string }) {
    if (busy || !create && !current) return;
    setBusy(true); setFailure(""); setSaved(false);
    try {
      const result = current
        ? await callCapability<Person>(ops.update.id, { ...patch, id: current.id, expectedVersion: current.version })
        : await callCapability<Person>(ops.create.id, patch);
      setDirty(false);
      setSaved(true);
      setEditing(patch.responsible && current ? "" : result.id);
      refresh();
    } catch (error) {
      // A grant can disappear while the profile is open in another browser.
      if (current && error instanceof CapabilityRefusal && (error.code === "not_found" || error.code === "forbidden" && !dirty)) {
        setDirty(false);
        setData(undefined);
        refresh();
        return;
      }
      setFailure(errorText(error));
      setBusy(false);
    }
  }
  const unit = (account: SharedAgent) => account.departmentId
    ? account.departmentName ?? t("identity.shared.unavailable") : t("identity.shared.root");
  const filtered = data?.accounts.filter(entry => [entry.name, unit(entry), entry.responsible.name]
    .some(value => value.toLowerCase().includes(search.trim().toLowerCase()))) ?? [];
  return <section className="id-shared" aria-label={t("identity.shared.title")} aria-busy={busy}>
    <header className="id-shared-row">
      {editing ? <Button icon={ArrowLeft} disabled={busy} onClick={() => navigate("back")}>
        {t("identity.shared.back")}</Button> : <p>{t("identity.shared.lead")}</p>}
      <Button icon={RefreshCw} disabled={busy} onClick={() => navigate("refresh")}>
        {t("identity.shared.refresh")}</Button>
    </header>
    {discard && <Confirm title={t("identity.shared.discard")} detail={t("identity.shared.unsaved")} action={t("identity.shared.discardAction")}
      close={() => setDiscard(undefined)} apply={() => {
        setDiscard(undefined);
        setDirty(false);
        if (discard === "back") select("");
        else { setData(undefined); refresh(); }
      }}/>}

    {failure && <p role="alert" className="error">{failure}</p>}
    {!failure && saved && !busy && !dirty && <p role="status">{t("identity.shared.saved")}</p>}
    {!data && !failure && <LoadingBar label={t("identity.agents.loading")}/>}
    {data && !editing && <>
      <div className="id-shared-row id-shared-tools">
        {!!data.accounts.length && <TextField type="search" placeholder={t("identity.shared.filter")} aria-label={t("identity.shared.filter")}
          value={search} onChange={event => setSearch(event.target.value)}/>}
        {(data.organization || data.departments.length > 0) && <Button icon={Plus} variant="filled" disabled={busy}
          onClick={() => select("new")}>{t("identity.shared.create")}</Button>}
      </div>
      {!filtered.length ? <p className="id-shared-empty">{t(data.accounts.length ? "identity.shared.noMatch" : "identity.shared.none")}</p>
        : <div className="id-shared-list">
          <div className="id-shared-columns" aria-hidden="true">
            <span>{t("identity.sa.name")}</span><span>{t("identity.shared.unit")}</span>
            <span>{t("identity.shared.owner")}</span><span>{t("identity.shared.status")}</span>
          </div>
          {filtered.map(entry => <button className="id-shared-card" key={entry.id} type="button" disabled={busy} onClick={() => select(entry.id)}>
            <span className="id-shared-identity">
              <AgentAvatar agentId={entry.id} agentName={entry.name} size={40} face={entry.agentProfile?.face ?? firstFace(entry.id)} owner={{ kind: "organization" }} still/>
              <span><strong>{entry.name}</strong><small>{entry.purpose}</small></span>
            </span>
            <span className="id-shared-unit">{unit(entry)}</span>
            <span className="id-shared-owner"><PersonChip id={entry.responsible.id} name={entry.responsible.name} size={24} embedded/></span>
            <Status account={entry}/><ChevronRight size={18}/>
          </button>)}
        </div>}
    </>}
    {data && editing && (current || create && (data.organization || data.departments.length > 0) ? <Details key={editing + "/" + (current?.version ?? revision)} account={current} data={data}
      unit={current ? unit(current) : ""} busy={busy} onDirty={setDirty} save={patch => void save(patch)}/> : !busy && <p>{t("identity.shared.missing")}</p>)}
  </section>;
}

function Status({ account }: { account: SharedAgent }) {
  const t = useT();
  return <span className="id-shared-status" data-active={account.state === "active" && account.responsible.active}>
    {t(!account.responsible.active ? "identity.shared.needsOwner" : account.state === "active" ? "identity.sa.active" : "identity.sa.disabled")}
  </span>;
}

function Confirm({ title, detail, action, close, apply }: {
  title: string; detail: string; action: string; close: () => void; apply: () => void;
}) {
  const t = useT();
  return <Dialog open title={title} description={detail} onOpenChange={open => { if (!open) close(); }}
    actions={<>
      <Button onClick={close}>{t("identity.sa.cancel")}</Button>
      <Button variant="danger" onClick={apply}>{action}</Button>
    </>}>{null}</Dialog>;
}

function Details({ account, data, unit, busy, onDirty, save }: {
  account?: SharedAgent; data: SharedAgents; unit: string; busy: boolean; onDirty: (value: boolean) => void; save: Save;
}) {
  const t = useT();
  const [name, setName] = useState(account?.name ?? "");
  const [purpose, setPurpose] = useState(account?.purpose ?? "");
  const [departmentId, setDepartment] = useState(data.organization ? "" : data.departments[0]?.id ?? "");
  const [person, setPerson] = useState<Person>();
  const [transfer, setTransfer] = useState(false);
  const [activity, setActivity] = useState(false);
  const [confirm, setConfirm] = useState<{ title: string; detail: string; patch: Change }>();
  const [initialFace] = useState(() => account ? account.agentProfile?.face ?? firstFace(account.id) : randomFace());
  const [face, setFace] = useState(initialFace);
  const [persona, setPersona] = useState<AgentPersona>(account?.agentProfile?.persona ?? "precise");
  const [home, setHome] = useState(account?.agentProfile?.homeSpace ?? "");
  const [spaces, setSpaces] = useState<Person[]>([]);
  const dirty = name !== (account?.name ?? "") || purpose !== (account?.purpose ?? "") ||
    persona !== (account?.agentProfile?.persona ?? "precise") || home !== (account?.agentProfile?.homeSpace ?? "") ||
    face !== initialFace ||
    (!account && Boolean(person || departmentId !== (data.organization ? "" : data.departments[0]?.id ?? "")));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  function reset() {
    setName(account?.name ?? "");
    setPurpose(account?.purpose ?? "");
    setHome(account?.agentProfile?.homeSpace ?? "");
    setFace(initialFace);
    setPersona(account?.agentProfile?.persona ?? "precise");
  }
  const read = useCallback<ReadTasks>(input => callCapability("identity.sharedagent.activity.list", { ...input, account: account?.id }), [account?.id]);
  useEffect(() => {
    let active = true;
    if (account?.canManage) void callCapability<Person[]>("chat.conversation.list", { kind: "space" })
      .then(found => { if (active) setSpaces(found); }, () => undefined);
    return () => { active = false; };
  }, [account?.canManage]);
  const picker = <div className="id-shared-person">
    {person ? <div className="id-shared-row"><strong>{person.name}</strong>
      <Button disabled={busy} onClick={() => setPerson(undefined)}>{t("identity.shared.other")}</Button></div>
      : <PeoplePicker kinds={["person"]} disabled={busy} label={t("identity.shared.pick")} placeholder={t("identity.shared.pick")}
        exclude={account ? [account.responsible.id, ...(transfer ? [] : (account.maintainers ?? []).map(entry => entry.id))] : []}
        onPick={entry => setPerson({ id: entry.id, name: entry.name })}/>}
  </div>;
  return <>
    <header className="id-shared-row id-shared-heading">
      <AgentAvatar agentId={account?.id ?? "shared"} agentName={name || t("identity.shared.create")} face={face} size={48} owner={{ kind: "organization" }} still/>
      <div><h2>{account?.name ?? t("identity.shared.create")}</h2>
        {account && <small>{unit} · {t("identity.shared.owner")} · {account.responsible.name}</small>}</div>
      {account && <Status account={account}/>}
      {account && <Button aria-expanded={activity} onClick={() => setActivity(!activity)}>{t("identity.agents.sa.activity")}</Button>}
    </header>
    {account && !account.responsible.active && <p role="alert">{t("identity.shared.inactive")}</p>}
    {activity && <ActivityList read={read} undo={false} empty={t("identity.agents.sa.none")} label={t("identity.agents.sa.activity")}/>}
    <div className="id-shared-layout">
      <form className="id-shared-block" onSubmit={event => {
        event.preventDefault();
        if (!dirty || !account && !person) return;
        save({ name: name.trim(), purpose: purpose.trim(), agentProfile: { face, persona, ...(home && { homeSpace: home }) },
          ...(!account && person && { responsible: person.id, ...(departmentId && { departmentId }) }) });
      }}>
        {!account && <>
          <p>{t("identity.shared.application")}</p>
          <label>{t("identity.shared.unit")}<SelectControl value={departmentId} onChange={event => setDepartment(event.target.value)}>
            {data.organization && <option value="">{t("identity.shared.root")}</option>}
            {data.departments.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </SelectControl></label>
          <strong>{t("identity.shared.owner")}</strong>{picker}
        </>}
        <fieldset disabled={busy || account?.state === "disabled" && !account.canManage}>
          {account && <h3>{t("identity.shared.profile")}</h3>}
          <TextField label={t("identity.sa.name")} maxLength={100} required value={name} onChange={event => setName(event.target.value)}/>
          <label>{t("identity.sa.purpose")}<textarea maxLength={500} rows={2} required value={purpose} onChange={event => setPurpose(event.target.value)}/></label>
          <label>{t("identity.shared.persona")}<SelectControl value={persona} onChange={event => setPersona(event.target.value as AgentPersona)}>
            {agentPersonaIds.map(id => <option key={id} value={id}>{t(`identity.shared.${id}`)}</option>)}
          </SelectControl></label>
          {account?.canManage && (spaces.length > 0 || home) && <label>{t("identity.shared.space")}
            <SelectControl value={home} onChange={event => setHome(event.target.value)}>
              <option value="">{t("identity.shared.noSpace")}</option>
              {home && !spaces.some(space => space.id === home) && <option value={home}>{t("identity.shared.spaceUnavailable")}</option>}
              {spaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
            </SelectControl></label>}
          <div className="id-shared-row">
            <Button onClick={() => setFace(randomFace())}>{t("identity.shared.newFace")}</Button>
            {account && dirty && <Button onClick={reset}>{t("identity.sa.cancel")}</Button>}
            <Button variant="filled" type="submit" disabled={!dirty || !name.trim() || !purpose.trim() || !account && !person}>{t(account ? "identity.sa.save" : "identity.shared.create")}</Button>
          </div>
        </fieldset>
      </form>
      {account?.canManage && <aside className="id-shared-block">
        <h3>{t("identity.shared.people")}</h3>
        <p>{t("identity.shared.access")}</p>
        {dirty && <p role="status">{t("identity.shared.saveFirst")}</p>}
        <fieldset disabled={busy || dirty}>
          <div className="id-shared-row">
            <PersonChip id={account.responsible.id} name={account.responsible.name} size={32} avatarOnly/>
            <span className="id-shared-name"><bdi>{account.responsible.name}</bdi><small>{t("identity.shared.owner")}</small></span>
            <Button onClick={() => { setTransfer(!transfer); setPerson(undefined); }}>
              {t(transfer ? "identity.sa.cancel" : "identity.shared.transfer")}</Button>
          </div>
          {account.maintainers?.map(entry => <div className="id-shared-row" key={entry.id}>
            <PersonChip id={entry.id} name={entry.name} size={32} avatarOnly/>
            <span className="id-shared-name"><bdi>{entry.name}</bdi><small>{t("identity.shared.maintainer")}</small></span>
            <Button aria-label={t("identity.shared.remove", { name: entry.name })} onClick={() =>
              setConfirm({ title: t("identity.shared.remove", { name: entry.name }), detail: t("identity.shared.removeHint", { name: account.name }), patch: { removeMaintainer: entry.id } })}>
              {t("identity.shared.removeAction")}</Button>
          </div>)}
          <strong>{t(transfer ? "identity.shared.transfer" : "identity.shared.add")}</strong>
          {picker}
          {person && <Button variant="filled" disabled={busy} onClick={() => transfer
            ? setConfirm({ title: t("identity.shared.transfer"), detail: t("identity.shared.warn", { name: person.name }), patch: { responsible: person.id } })
            : save({ addMaintainer: person.id })}>{t(transfer ? "identity.shared.transfer" : "identity.shared.add")}</Button>}
        </fieldset>
        {account.canDisable && <div className="id-shared-row id-shared-state">
          <span>{t("identity.shared.status")}</span>
          <Button disabled={busy || dirty || account.state === "disabled" && !account.responsible.active}
            onClick={() => account.state === "active" ? setConfirm({ title: t("identity.sa.disable"), detail: t("identity.shared.stop", { name: account.name }), patch: { state: "disabled" } })
              : save({ state: "active" })}>{t(account.state === "active" ? "identity.sa.disable" : "identity.sa.enable")}</Button>
        </div>}
      </aside>}
    </div>
    {confirm && <Confirm title={confirm.title} detail={confirm.detail} action={confirm.patch.removeMaintainer ? t("identity.shared.removeAction") : confirm.title}
      close={() => setConfirm(undefined)} apply={() => { setConfirm(undefined); save(confirm.patch); }}/>}
  </>;
}
