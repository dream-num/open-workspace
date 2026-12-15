import { forwardRuleChanged, forwardingRules, type ChatMessage, type ConversationView, type ForwardPreview, type ForwardRuleView } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { RecipientPicker } from "@open-workspace/client-core/people/RecipientPicker";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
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

function PlatformMembers({ entry, target, name }: { entry: ForwardRuleView; target: string; name: string }) {
  const t = useT();
  const [page, setPage] = useState<{ members?: string[]; next?: string }>();
  const [busy, setBusy] = useState(false);
  const reading = useRef(0);
  useEffect(() => () => { reading.current++; }, []);
  async function read(after?: string) {
    const sequence = ++reading.current;
    setBusy(true);
    try {
      const result = await callCapability<{ members?: string[]; next?: string }>(forwardingRules.members.id, {
        conversation: entry.rule.source.conversation, rule: entry.rule.id, target, ...(after && { after }),
      });
      if (sequence === reading.current) setPage(previous => result.members ? {
        members: [...new Set([...(after ? previous?.members ?? [] : []), ...result.members])], next: result.next,
      } : {});
    } catch {
      if (sequence === reading.current) setPage({});
    } finally {
      if (sequence === reading.current) setBusy(false);
    }
  }
  return <div>
    {page && <p aria-live="polite">{t("chat.rules.destinationMembers", { name,
      people: page.members ? page.members.join(", ") || t("chat.rules.noMembers") : t("chat.rules.unknown") })}</p>}
    {(!page || page.next) && <button type="button" className="text-button" disabled={busy}
      onClick={() => void read(page?.next)}>{t(page?.next ? "chat.rules.morePeople" : "chat.rules.showPeople", { name })}</button>}
  </div>;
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
    <div><strong>{t(entry.rule.direction === "incoming" ? "chat.rules.incomingDirection" : entry.rule.direction === "two-way" ? "chat.rules.pairedDirection" : "chat.rules.direction", { source: entry.sourceName, target: entry.destinations.map(dest => dest.name).join(", ") })}</strong>
      <p>{t(`chat.rules.state.${entry.rule.state}`)}{entry.rule.stopped && ` · ${t(`chat.rules.why.${entry.rule.stopped.why}`)}`}</p>
      {entry.rule.direction !== "incoming" && entry.destinations.map(dest => !admin && dest.recipient.kind === "target"
        ? <PlatformMembers key={entry.version + ":" + dest.recipient.id} entry={entry} target={dest.recipient.id} name={dest.name}/>
        : <p key={dest.recipient.id}>{t("chat.rules.destinationMembers", { name: dest.name, people: dest.members ? dest.members.join(", ") || t("chat.rules.noMembers") : t("chat.rules.unknown") })}</p>)}
      {entry.receivePrivateText && <p>{t("chat.rules.receivingPrivateText")}</p>}
      {entry.flow && <p>{manager ? <a href={`#/flows/f/${encodeURIComponent(entry.flow)}`}>{t("chat.rules.openFlow")}</a> : t("chat.rules.managedInFlows")}</p>}
      {(manager || admin) && <div className="ch-dialog-actions">
        {manager && !entry.flow && !entry.receivePrivateText && <button type="button" className="text-button" disabled={busy} onClick={() => void customize(entry)}>{t("chat.rules.customize")}</button>}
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
  const [incoming, setIncoming] = useState(false);
  const [sendBoth, setSendBoth] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [examples, setExamples] = useState<ChatMessage[]>([]);
  const [message, selectMessage] = useState("");
  const [example, setExample] = useState(() => t("chat.rules.exampleText"));
  const [review, setReview] = useState<{ key: string; value: ForwardPreview }>();
  const reviewKey = JSON.stringify([room.id, selection?.operation, message, example, sendBoth]);
  const shown = review?.key === reviewKey ? review.value.destinations[0] : undefined;
  const running = useRef(false);
  const manager = room.role === "manager";
  const pairedTarget = selection?.person.target?.pairedWritesOnly;
  const incomingOnly = selection?.person.target?.can.post === false || Boolean(pairedTarget && !sendBoth);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void chatApi.members(room.id).then(members => { if (active) setPeople(members.map(member => member.name)); }, error => { if (active) setProblem(errorText(error)); });
    return () => { active = false; };
  }, [open, room.id, room.memberCount]);
  useEffect(() => {
    if (!open || !manager) return;
    let active = true;
    void chatApi.messages({ conversation: room.id, limit: 20 }).then(page => {
      if (active) setExamples(page.messages.filter(entry => !entry.notice && !entry.removed && !entry.unavailable).reverse());
    }, failure => { if (active) setProblem(errorText(failure)); });
    return () => { active = false; };
  }, [open, manager, room.id]);
  useEffect(() => {
    const person = selection?.person;
    if (!open || !manager || incomingOnly || !person?.id || person.kind === "me" || !example.trim() && !message) return;
    let active = true;
    setProblem("");
    void callCapability<ForwardPreview>(forwardingRules.preview.id, { conversation: room.id, recipient: { kind: person.kind, id: person.id },
      example: example.trim() || t("chat.rules.exampleText"), ...(message && { message }) }).then(value => {
      if (active) setReview({ key: reviewKey, value });
    }, failure => { if (active) setProblem(errorText(failure)); });
    return () => { active = false; };
  }, [open, manager, reviewKey]);
  async function enable() {
    const person = selection?.person;
    if (running.current || !selection || !person?.id || person.kind === "me" || (incomingOnly ? !incoming : !shown || shown.refusal)) return;
    running.current = true; setBusy(true); setProblem("");
    try { await callCapability(forwardingRules.create.id, { conversation: room.id, recipient: { kind: person.kind, id: person.id }, operation: selection.operation, ...(incoming && { receivePrivateText: true }), ...(pairedTarget && sendBoth && { sendPairedText: true }) }); choose(undefined); reload(); }
    catch (failure) { setProblem(errorText(failure)); }
    finally { running.current = false; setBusy(false); }
  }
  const sources = rows.filter(row => row.rule.state === "active" && row.rule.direction === "incoming").flatMap(row => row.destinations.map(dest => dest.name));
  const destinations = rows.filter(row => row.rule.state === "active" && row.rule.direction !== "incoming").flatMap(row => row.destinations.map(dest => dest.name));
  const stopped = manager && rows.some(row => row.rule.state === "stopped");
  const summary = t("chat.rules.header", { targets: [...new Set(destinations)].join(", ") });
  return <>{destinations.length > 0 && <button type="button" className="ch-rule-status" title={summary} onClick={onOpen}>{summary}</button>}
    {sources.length > 0 && <button type="button" className="ch-rule-status" onClick={onOpen}>{t("chat.rules.sourceHeader", { targets: sources.join(", ") })}</button>}
    {stopped && <button type="button" className="ch-rule-status" onClick={onOpen}>{t("chat.rules.stoppedNotice")}</button>}
    {open && <Dialog title={t("chat.rules.title")} className="ch-forward-rules" onClose={onClose}>
      <p>{t("chat.rules.sourceMembers", { source: room.name, people: people?.join(", ") || t("chat.rules.unknown") })}</p>
      <RuleRows rows={rows} manager={manager} reload={reload}/>
      {manager && <><RecipientPicker label={t("chat.rules.target")} placeholder={t("chat.rules.target")} purpose="rule" from={room.id} disabled={busy} chosen={selection ? [selection.person] : []}
        onPick={person => { setSendBoth(false); setIncoming(false); choose({ person, operation: messageId() }); }} onRemove={() => { setIncoming(false); choose(undefined); }}/>
        {selection?.person.target?.privatePairing && selection.person.target.connection === "app" &&
          <label className="ch-label"><input type="checkbox" disabled={busy} checked={incoming} onChange={event => { setIncoming(event.currentTarget.checked); if (!event.currentTarget.checked) setSendBoth(false); }}/>
            {t(incomingOnly || pairedTarget ? "chat.rules.receiveOnly" : "chat.rules.receivePrivateText", { platform: selection.person.target.display.platform })}</label>}
        {pairedTarget && selection?.person.target?.can.post && incoming && <label className="ch-label"><input type="checkbox" disabled={busy} checked={sendBoth} onChange={event => setSendBoth(event.currentTarget.checked)}/>{t("chat.rules.sendPaired", { target: selection.person.name })}</label>}
        {selection && !incomingOnly && <section aria-label={t("chat.rules.preview")}>
          <label className="ch-label">{t("chat.rules.exampleMessage")}<SelectControl value={message} onChange={event => selectMessage(event.target.value)}>
            <option value="">{t("chat.rules.writeExample")}</option>
            {examples.map(entry => <option key={entry.id} value={entry.id}>{entry.text || entry.files.map(file => file.name).join(", ")}</option>)}
          </SelectControl></label>
          {!message && <label className="ch-label">{t("chat.rules.sample")}<textarea value={example} maxLength={4096} onChange={event => setExample(event.target.value)}/></label>}
          {shown && <><h3>{shown.name}</h3>
            {shown.refusal ? <p role="alert">{t(`chat.forward.refusal.${shown.refusal}`)}</p> : <p className="ch-forward-text" dir="auto">{shown.text}</p>}
            {shown.files.filter(file => !file.allCanOpen).map(file => <p key={file.id}>{file.name} · {t("chat.forward.restricted")}</p>)}</>}
        </section>}
        <button type="button" className="text-button" disabled={busy || (incomingOnly ? !incoming : !shown || !!shown.refusal)} onClick={() => void enable()}>{t(incomingOnly ? "chat.rules.startReceiving" : "chat.rules.enable")}</button></>}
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
