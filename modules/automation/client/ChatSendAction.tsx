import { useEffect, useRef, useState, type ReactNode } from "react";
import { isExpression, resolve, valueOf, type Reference } from "@open-workspace/automation-contracts/expression";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { RecipientPicker } from "@open-workspace/client-core/people/RecipientPicker";
import { errorText } from "@open-workspace/client-core/shell";
import type { Recipient, RecipientRef } from "@open-workspace/core/recipient";

type Preview = { personal: boolean; destinations: { recipient: RecipientRef; name: string; text: string; reason?: string }[] };
const preview = (flow: string, from: string | undefined, recipients: RecipientRef[], text: string) =>
  callCapability<Preview>("chat.flowmessage.preview", { flow, ...(from && { from }), recipients, text });
const idOf = (ref: RecipientRef) => ref.kind === "me" ? ref.target : ref.id;

/** Edits stay in this panel until the author has seen example text for every resolved destination. */
export function ChatSendAction({ file, from, input, onChange, textControl, memberControl }: {
  file: string; from?: string; input: Record<string, unknown>; onChange(input: Record<string, unknown>): void;
  textControl(value: unknown, change: (value: unknown) => void): ReactNode;
  memberControl(choose: (field: Reference) => void): ReactNode;
}) {
  const t = useT();
  const [refs, setRefs] = useState<RecipientRef[]>(Array.isArray(input.recipients) ? input.recipients : []);
  const [text, setText] = useState<unknown>(input.text ?? "");
  const [example, setExample] = useState('{\n  "input": {},\n  "steps": {}\n}');
  const [personal, setPersonal] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  const [answer, setAnswer] = useState<{ selection: string; value: Preview }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const selection = JSON.stringify([file, from, refs, text, example]);
  const rendered = answer?.selection === selection ? answer.value : undefined;
  const hasVariables = isExpression(text) || refs.some(ref => isExpression(idOf(ref)));
  useEffect(() => {
    let active = true;
    // Resolving saved fixed names never creates a room or a message. Dynamic ids belong to the example below.
    const fixed = refs.filter(ref => !isExpression(idOf(ref)));
    void preview(file, from, fixed, "").then(value => {
      if (!active) return;
      setPersonal(value.personal);
      setNames(current => ({ ...current, ...Object.fromEntries(value.destinations.map(d => [JSON.stringify(d.recipient), d.name])) }));
    }, problem => { if (active) setError(errorText(problem)); });
    return () => { active = false; generation.current++; };
  }, [file, from]);
  const add = (ref: RecipientRef, name?: string) => {
    if (!refs.some(each => JSON.stringify(each) === JSON.stringify(ref))) setRefs([...refs, ref]);
    if (name) setNames(current => ({ ...current, [JSON.stringify(ref)]: name }));
  };
  const chosen: Recipient[] = refs.map(ref => ({ kind: ref.kind, id: idOf(ref), name: names[JSON.stringify(ref)] ?? idOf(ref) ?? t("workspace.recipients.me") }));
  async function show() {
    const turn = ++generation.current;
    setBusy(true); setError(""); setAnswer(undefined);
    try {
      const sample = hasVariables ? JSON.parse(example) as { input?: unknown; steps?: Record<string, unknown> } : {};
      const scope = { input: sample.input ?? {}, variables: { workflow: { input: sample.input ?? {} }, input: sample.input ?? {}, context: sample.steps ?? {} } };
      const content = resolve(text, scope);
      const recipients = resolve(refs, scope);
      if (typeof content !== "string" || !content.trim() || !Array.isArray(recipients) || recipients.some(ref => ref.kind !== "me" && typeof ref.id !== "string")) {
        throw new Error(t("flows.chatMessage.exampleError"));
      }
      const response = await preview(file, from, recipients, content);
      if (turn === generation.current) { setPersonal(response.personal); setAnswer({ selection, value: response }); }
    } catch (problem) {
      if (turn === generation.current) setError(errorText(problem));
    } finally { if (turn === generation.current) setBusy(false); }
  }
  return <>
    <fieldset className="fl-recipients">
      <legend>{t("flows.chatMessage.recipients")}</legend>
      <RecipientPicker purpose="flow" shared={!personal} from={from} label={t("flows.chatMessage.recipients")} chosen={chosen}
        onPick={r => add(r.kind === "me" ? { kind: "me", ...(r.id && { target: r.id }) } : { kind: r.kind, id: r.id! }, r.name)}
        onRemove={r => setRefs(refs.filter(ref => ref.kind !== r.kind || idOf(ref) !== r.id))}/>
    </fieldset>
    <div className="fl-field"><span>{t("flows.chatMessage.memberField")}</span>{memberControl(field => add({ kind: "member", id: valueOf([field]) }))}</div>
    <div className="fl-field"><span>{t("flows.chatMessage.text")}</span>{textControl(text, setText)}</div>
    {hasVariables && <label className="fl-field">{t("flows.chatMessage.example")}<textarea value={example} rows={5} onChange={e => setExample(e.target.value)}/></label>}
    <button type="button" className="fl-text-button" disabled={busy || !refs.length} onClick={() => void show()}>{t("flows.chatMessage.preview")}</button>
    {error && <p role="alert" className="fl-error">{error}</p>}
    {rendered && <section className="fl-chat-preview" aria-label={t("flows.chatMessage.preview")}>
      {rendered.destinations.map(d => <div className="fl-field" key={JSON.stringify(d.recipient)}><strong>{d.name}</strong>
        <p>{d.reason ? t(d.reason === "sharedFlow" ? "flows.chatMessage.shared" : "flows.chatMessage.unavailable") : d.text}</p></div>)}
      <button type="button" className="fl-button primary" disabled={!rendered.destinations.length || rendered.destinations.some(d => d.reason)}
        onClick={() => onChange({ recipients: refs, text })}>{t("flows.chatMessage.apply")}</button>
    </section>}
  </>;
}
