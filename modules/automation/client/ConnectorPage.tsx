// Review the agent-reported card and edit who can use it at the connector version the administrator has seen.
import { useState, type ReactNode } from "react";
import { mcpProviderFor, type ConnectorAudience, type ConnectorView } from "@open-workspace/automation-contracts/connectors";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft } from "@open-workspace/client-core/ui/icons";
import { audienceKind, AudienceLabel, catalogHref, connectorHref, ConnectorState } from "./ConnectorCatalog";
import { useLoaded } from "./api";
import { ProviderMark } from "./McpProvider";

function ConnectorMark({ connector }: { connector: ConnectorView }) {
  const provider = mcpProviderFor(connector);
  if (provider) return <ProviderMark id={provider.id} size={40}/>;
  return <span aria-hidden="true" className="cn-initial">{Array.from(connector.name.trim())[0]}</span>;
}

function CardField({ label, children }: { label: string; children: ReactNode }) {
  const t = useT();
  return <div><dt>{t("flows.connectors.cardField", { field: label })}</dt><dd>{children}</dd></div>;
}

export function ConnectorPage({ id, audience, fromList }: { id: string; audience: boolean; fromList: boolean }) {
  const t = useT();
  const loaded = useLoaded(() => callCapability<ConnectorView[]>("automation.admin.connector.list"), [id]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const c = loaded.value?.find((item) => item.id === id);
  const href = connectorHref(id);
  const back = fromList ? catalogHref : href;
  const act = async (work: () => Promise<ConnectorView>, after?: () => void) => {
    setBusy(true); setProblem("");
    try {
      const updated = await work();
      loaded.setValue((items) => items?.map((item) => item.id === id ? updated : item));
      after?.();
    } catch (error) {
      if (error instanceof CapabilityRefusal && error.code === "conflict") {
        setProblem(t(audience ? "flows.connectors.audienceConflict" : "flows.connectors.conflict"));
        await loaded.reload();
      } else setProblem(errorText(error));
    } finally { setBusy(false); }
  };
  const notice = (problem || loaded.error) ? <p className="ad-error" role="alert">{problem || errorText(loaded.error)}</p> : null;
  if (!c) return <section className="cn-details"><a href={catalogHref}>{t("flows.connectors.adminTitle")}</a>{notice}
    {loaded.value || loaded.error ? <p role="status">{t("flows.connectors.missing")}</p> : <LoadingBar label={t("flows.loading")}/>}</section>;
  const update = (fields: object) => callCapability<ConnectorView>("automation.admin.connector.update", { id, expectedVersion: c.version, ...fields });
  if (audience) return <AudiencePage key={c.version} connector={c} back={back} busy={busy} notice={notice}
    save={(value) => act(() => update({ audience: value }), () => { location.hash = back; })}/>;
  const card = c.card;
  const readAgain = () => act(async () => {
    const result = await callCapability<{ connector: ConnectorView; ok: boolean; message?: string }>("automation.admin.connector.refresh", { id });
    if (!result.ok && result.message) setProblem(result.message);
    return result.connector;
  });
  return <section className="cn-details">
    <a className="cn-back" href={catalogHref}><ArrowLeft size={18}/>{t("flows.connectors.adminTitle")}</a>
    <header className="cn-detail-heading"><ConnectorMark connector={c}/><div className="cn-identity"><h1>{c.name}</h1><p>{c.id}</p><ConnectorState connector={c}/></div>
      <div className="cn-page-actions"><a className="ad-button" href={href + "/audience"}>{t("flows.connectors.changeAudience")}</a>
        {c.kind === "agent" && c.review !== "allowed" ? <button className="ad-button primary" disabled={busy} onClick={() => void act(() => update({ review: "allowed" }))}>{t("flows.connectors.allow")}</button>
          : <button className="ad-button primary" disabled={busy} onClick={() => void act(() => update({ enabled: !c.enabled }))}>{t(c.enabled ? "flows.connectors.turnOff" : "flows.connectors.turnOn")}</button>}
      </div></header>
    {notice}
    {card && c.review !== "allowed" && <p role="status" className="cn-review-note">{t(c.review === "changed" ? "flows.connectors.heldReason" : "flows.connectors.unreviewed")}</p>}
    <section className="cn-fact-card">
      <header><h2>{t(card ? "flows.connectors.agentDetails" : "flows.connectors.mcpDetails")}</h2>
        <button className="ad-button" disabled={busy} onClick={() => void readAgain()}>{t("flows.connectors.readAgain")}</button></header>
      {card ? <dl className="cn-facts">
        <CardField label={t("flows.mine.name")}>{card.name}</CardField>
        <CardField label={t("flows.connectors.provider")}>{card.provider || t("flows.connectors.notReported")}</CardField>
        <CardField label={t("flows.connectors.version")}>{card.version || t("flows.connectors.notReported")}</CardField>
        <CardField label={t("flows.connectors.description")}>{card.description || t("flows.connectors.notReported")}</CardField>
        <CardField label={t("flows.connectors.skills")}>{card.skills.length ? <ul>{card.skills.map((skill, index) =>
          <li key={index}><strong>{skill.name}</strong> <code>{skill.id}</code><p>{skill.description}</p></li>)}</ul> : t("flows.connectors.noSkills")}</CardField>
      </dl> : <dl className="cn-facts"><div><dt>{t("flows.connectors.signIn")}</dt><dd>{c.signIn.kind === "none" ? t("flows.connectors.signInKind.none") : t(`flows.connections.proofKind.${c.signIn.kind}`)}</dd></div>
        <div><dt>{t("flows.connectors.connected")}</dt><dd>{c.people}</dd></div><div><dt>{t("flows.connectors.addressColumn")}</dt><dd>{c.address}</dd></div></dl>}
    </section>
    <section className="cn-fact-card"><header><h2>{t("flows.connectors.accessPlaces")}</h2></header>
      <dl className="cn-access-facts"><div><dt>{t("flows.connectors.audience")}</dt><dd><AudienceLabel audience={c.audience}/></dd></div>
        <div><dt>{t("flows.connectors.places")}</dt><dd>{t(c.audience.places.includes("chat") ? "flows.connectors.chat" : "flows.connectors.noPlaces")}</dd></div></dl>
    </section>
  </section>;
}

function AudiencePage({ connector: c, back, save, notice, busy }: {
  connector: ConnectorView; back: string; save: (audience: ConnectorAudience) => Promise<void>; notice: ReactNode; busy: boolean;
}) {
  const t = useT();
  const [mode, setMode] = useState(audienceKind(c.audience));
  const [people, setPeople] = useState(c.audience.people);
  const [groups, setGroups] = useState(c.audience.groups);
  const [chat, setChat] = useState(c.audience.places.includes("chat"));
  const members = useLoaded(() => callCapability<{ userId: string; name: string }[]>("organization.member.list"), []);
  const directory = useLoaded(() => callCapability<{ id: string; name: string }[]>("organization.group.list"), []);
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id];
  const labels = { everyone: "flows.connections.everyoneChoice", chosen: "flows.connectors.chosen", nobody: "flows.connectors.nobody" };
  return <section className="cn-audience">
    <form onSubmit={(event) => { event.preventDefault(); void save({ everyone: mode === "everyone", people: mode === "chosen" ? people : [], groups: mode === "chosen" ? groups : [], places: chat ? ["chat"] : [] }); }}>
      <h1>{t("flows.connectors.setAccess")}</h1><div className="cn-audience-identity"><ConnectorMark connector={c}/><div><strong>{c.name}</strong><p>{c.id}</p></div></div>
      {notice}
      {c.kind !== "agent" && <p>{t("flows.connectors.audienceNote")}</p>}
      <div className="cn-audience-options"><fieldset><legend>{t("flows.connectors.audience")}</legend>
        {(["everyone", "chosen", "nobody"] as const).map((key) => <div key={key}>
          <label className="cn-radio"><input type="radio" name="audience" checked={mode === key} onChange={() => setMode(key)}/>
            <span>{t(labels[key])}<small>{t(`flows.connectors.${key}Hint`)}</small></span></label>
          {key === "chosen" && mode === key && <div className="cn-picks">
            {directory.error || members.error ? <p role="alert">{errorText(directory.error || members.error)}</p> : null}
            {directory.value?.map((g) => <label key={g.id}><input type="checkbox" checked={groups.includes(g.id)} onChange={() => setGroups(toggle(groups, g.id))}/>{t("flows.connections.groupNamed", { name: g.name })}</label>)}
            {members.value?.map((m) => <label key={m.userId}><input type="checkbox" checked={people.includes(m.userId)} onChange={() => setPeople(toggle(people, m.userId))}/>{m.name}</label>)}
          </div>}
        </div>)}
      </fieldset><fieldset><legend>{t("flows.connectors.mentionPlaces")}</legend>
        <label className="cn-radio"><input type="checkbox" checked={chat} onChange={(event) => setChat(event.target.checked)}/>{t("flows.connectors.chat")}</label>
      </fieldset></div>
      <footer><a href={back}>{t("flows.cancel")}</a><button className="ad-button primary" disabled={busy || (mode === "chosen" && !people.length && !groups.length)}>{t("flows.connections.save")}</button></footer>
    </form>
  </section>;
}
