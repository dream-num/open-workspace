import { useEffect, useRef, useState, type FormEvent } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { AgentPersona } from "@open-workspace/copilot-contracts";
import { changeAgent, loadAgent } from "./agent-store";
import { createConversationStore, running } from "./store";

export function FirstIdentityConversation({ onThinking, onSaving, onSaved, onSkip }: {
  onThinking(value: boolean): void;
  onSaving(value: boolean): void;
  onSaved(previous: number, version: number, updated?: { name: string; persona: AgentPersona }): void;
  onSkip(): Promise<void>;
}) {
  const t = useT();
  const [store] = useState(() => createConversationStore("identity"));
  const conversation = store.useConversation();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState("");
  const last = conversation.turns.at(-1)?.run;
  const proposal = last?.context?.identityProposal;
  const mounted = useRef(true);
  const working = busy || Boolean(running(conversation));

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; void store.stop(); };
  }, [store]);
  useEffect(() => { onThinking(working); return () => onThinking(false); }, [working, onThinking]);

  async function say(text: string) {
    setBusy(true);
    setFailure("");
    try {
      await store.say(text);
      if (!mounted.current) await store.stop();
    } finally { setBusy(false); }
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (working || !message.trim()) return;
    const text = message.trim();
    setMessage("");
    if (text.toLocaleLowerCase() === t("copilot.setup.intro.skip").toLocaleLowerCase() || text.toLowerCase() === "skip") await onSkip();
    else await say(text);
  }
  async function confirm() {
    if (!proposal || working) return;
    onSaving(true);
    setFailure("");
    setBusy(true);
    try {
      const agent = await changeAgent({ name: proposal.name, persona: proposal.persona }, proposal.expectedVersion);
      onSaved(proposal.expectedVersion, agent.version, { name: agent.name, persona: agent.persona });
      setSaved(true);
      await store.say(t("copilot.setup.intro.confirmed", { name: agent.name, persona: t(`copilot.persona.${agent.persona}`) }));
    } catch (error) {
      if (error instanceof CapabilityRefusal && error.code === "conflict") await loadAgent(true);
      setFailure(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); onSaving(false); }
  }
  return <section aria-label={t("copilot.setup.intro.heading")} className="cp-identity-talk">
    {!last && <div className="setup-actions"><button type="button" disabled={working} onClick={() => void say(t("copilot.setup.intro.greet"))}>{t("copilot.setup.intro.greet")}</button></div>}
    <div role="log" aria-label={t("copilot.setup.intro.heading")} aria-live="polite">
      {conversation.turns.map(({ run }) => <div key={run.id}><p className="cp-prompt">{run.prompt}</p><p>{run.answer}</p>
        {run.error && <p role="alert">{run.error}</p>}</div>)}
    </div>
    {working && <p role="status">{t("copilot.thinking")}</p>}
    {last && !saved && <form onSubmit={event => void send(event)}>
      <label className="setup-field">{t("copilot.setup.intro.reply")}<input value={message} disabled={working} onChange={event => setMessage(event.target.value)}/></label>
      <div className="setup-actions"><button type="submit" disabled={working || !message.trim()}>{t("copilot.send")}</button>
      {proposal && <button type="button" className="primary" disabled={working} onClick={() => void confirm()}>
        {t("copilot.setup.intro.confirm", { name: proposal.name, persona: t(`copilot.persona.${proposal.persona}`) })}
      </button>}</div>
    </form>}
    {(failure || conversation.error) && <p role="alert">{failure || conversation.error}</p>}
  </section>;
}
