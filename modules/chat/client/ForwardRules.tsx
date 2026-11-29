import { forwardRuleChanged, forwardingRules, type ConversationView, type ForwardRuleView } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { RecipientPicker } from "@open-workspace/client-core/people/RecipientPicker";
import { errorText } from "@open-workspace/client-core/shell";
import type { Recipient } from "@open-workspace/core/recipient";
import { useEffect, useRef, useState } from "react";
import { Dialog } from "./Dialogs";
import { chatApi } from "./api";
import { messageId } from "./local";

type RulePage = { rules: ForwardRuleView[]; next?: string };
function useRules(source?: string) {
  const [rows, setRows] = useState<ForwardRuleView[]>([]);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const reload = () => refresh(version => version + 1);
  useLiveEvents([forwardRuleChanged], event => {
    if (!source || (event.data as { conversation: string }).conversation === source) reload();
  });
  useEffect(() => {
    let active = true;
    async function read() {
      const rows: ForwardRuleView[] = [];
      let after: string | undefined;
      do {
        const result: RulePage = await callCapability(source ? forwardingRules.list.id : forwardingRules.adminList.id, { ...(source && { conversation: source }), ...(after && { after }), limit: 100 });
        if (!active) return;
        rows.push(...result.rules);
        after = result.next;
      } while (after);
      setRows(rows);
      setError("");
    }
    void read().catch(failure => { if (active) { setRows([]); setError(errorText(failure)); } });
    return () => { active = false; };
  }, [source, revision]);
  return { rows, error, reload };
}

function RuleRows({ rows, manager, admin, reload }: { rows: ForwardRuleView[]; manager?: boolean; admin?: boolean; reload(): void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<{ id: string; version: number }>();
  async function change(entry: ForwardRuleView, action: "resume" | "pause" | "remove") {
    setBusy(true); setError("");
    try { await callCapability(forwardingRules[action].id, { rule: entry.rule.id, expectedVersion: entry.version }); }
    catch (failure) { setError(errorText(failure)); }
    finally { setRemoving(undefined); setBusy(false); reload(); }
  }
  async function customize(entry: ForwardRuleView) {
    setBusy(true); setError("");
    try {
      const { flow } = await callCapability<{ flow: string }>(forwardingRules.customize.id, { rule: entry.rule.id, expectedVersion: entry.version });
      location.hash = `#/flows/f/${encodeURIComponent(flow)}`;
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); reload(); }
  }
  return <>{rows.length > 0 && <ul className="ch-members">{rows.map(entry => <li key={entry.rule.id}>
    <div><strong>{t("chat.rules.direction", { source: entry.sourceName, target: entry.destinations.map(dest => dest.name).join(", ") })}</strong>
      <p>{t(`chat.rules.state.${entry.rule.state}`)}{entry.rule.stopped && ` · ${t(`chat.rules.why.${entry.rule.stopped.why}`)}`}</p>
      {entry.destinations.map(dest => <p key={dest.recipient.id}>{t("chat.rules.destinationMembers", { name: dest.name, people: dest.members ? dest.members.join(", ") || t("chat.rules.noMembers") : t("chat.rules.unknown") })}</p>)}
      {entry.flow && <p>{manager ? <a href={`#/flows/f/${encodeURIComponent(entry.flow)}`}>{t("chat.rules.openFlow")}</a> : t("chat.rules.managedInFlows")}</p>}
      {(manager || admin) && <div className="ch-dialog-actions">
        {manager && !entry.flow && <button type="button" className="text-button" disabled={busy} onClick={() => void customize(entry)}>{t("chat.rules.customize")}</button>}
        {entry.rule.state === "active" && <button type="button" className="text-button" disabled={busy} onClick={() => void change(entry, "pause")}>{t("chat.rules.pause")}</button>}
        {manager && entry.rule.state !== "active" && <button type="button" className="text-button" disabled={busy} onClick={() => void change(entry, "resume")}>{t("chat.rules.resume")}</button>}
        {removing?.id === entry.rule.id && removing.version === entry.version ? <>
          <button type="button" className="text-button" onClick={() => setRemoving(undefined)}>{t("chat.cancel")}</button>
          <button type="button" disabled={busy} className="text-button" onClick={() => void change(entry, "remove")}>{t("chat.rules.confirmRemove")}</button></>
          : <button type="button" className="text-button" disabled={busy} onClick={() => setRemoving({ id: entry.rule.id, version: entry.version })}>{t("chat.remove")}</button>}
      </div>}
    </div></li>)}</ul>}{error && <p role="alert" className="ch-error">{error}</p>}</>;
}

export function ConversationRules({ room, open, onOpen, onClose }: { room: ConversationView; open: boolean; onOpen(): void; onClose(): void }) {
  const t = useT();
  const { rows, error, reload } = useRules(room.id);
  const [people, setPeople] = useState<string[]>();
  const [selection, choose] = useState<{ person: Recipient; operation: string }>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const manager = room.role === "manager";
  useEffect(() => {
    if (!open) return;
    let active = true;
    void chatApi.members(room.id).then(members => { if (active) setPeople(members.map(member => member.name)); }, error => { if (active) setProblem(errorText(error)); });
    return () => { active = false; };
  }, [open, room.id, room.memberCount]);
  async function enable() {
    const person = selection?.person;
    if (running.current || !selection || !person?.id || person.kind === "me") return;
    running.current = true; setBusy(true); setProblem("");
    try { await callCapability(forwardingRules.create.id, { conversation: room.id, recipient: { kind: person.kind, id: person.id }, operation: selection.operation }); choose(undefined); reload(); }
    catch (failure) { setProblem(errorText(failure)); }
    finally { running.current = false; setBusy(false); }
  }
  const destinations = rows.filter(row => row.rule.state === "active").flatMap(row => row.destinations.map(dest => dest.name));
  const stopped = manager && rows.some(row => row.rule.state === "stopped");
  const summary = t("chat.rules.header", { targets: [...new Set(destinations)].join(", ") });
  return <>{destinations.length > 0 && <button type="button" className="ch-rule-status" title={summary} onClick={onOpen}>{summary}</button>}
    {stopped && <button type="button" className="ch-rule-status" onClick={onOpen}>{t("chat.rules.stoppedNotice")}</button>}
    {open && <Dialog title={t("chat.rules.title")} className="ch-forward-rules" onClose={onClose}>
      <p>{t("chat.rules.sourceMembers", { source: room.name, people: people?.join(", ") || t("chat.rules.unknown") })}</p>
      <RuleRows rows={rows} manager={manager} reload={reload}/>
      {manager && <><RecipientPicker label={t("chat.rules.target")} placeholder={t("chat.rules.target")} purpose="rule" from={room.id} disabled={busy} chosen={selection ? [selection.person] : []}
        onPick={person => choose({ person, operation: messageId() })} onRemove={() => choose(undefined)}/>
        <button type="button" className="text-button" disabled={!selection || busy} onClick={() => void enable()}>{t("chat.rules.enable")}</button></>}
      {(problem || error) && <p role="alert" className="ch-error">{problem || error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.close")}</button></div>
    </Dialog>}
  </>;
}

export function AdminForwardRules() {
  const t = useT();
  const { rows, error, reload } = useRules();
  return <section><h2>{t("chat.rules.title")}</h2><RuleRows rows={rows} admin reload={reload}/>
    {!rows.length && !error && <p>{t("chat.rules.empty")}</p>}{error && <p role="alert">{error}</p>}</section>;
}
