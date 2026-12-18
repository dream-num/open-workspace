import { useEffect, useRef, useState, type FormEvent } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { Check, Send, Sparkles } from "@open-workspace/client-core/ui/icons";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import type { AgentPersona } from "@open-workspace/copilot-contracts";
import { Answer } from "./Answer";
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
    {!last && <Button variant="tonal" icon={Sparkles} disabled={working} onClick={() => void say(t("copilot.setup.intro.greet"))}>{t("copilot.setup.intro.greet")}</Button>}
    <div role="log" aria-label={t("copilot.setup.intro.heading")} aria-live="polite">
      {conversation.turns.map(({ run }) => <div className="cp-turn" key={run.id}>
        <p className="cp-prompt">{run.prompt}</p>
        {run.answer && <div className="cp-answer"><div className="cp-text"><Answer text={run.answer} scoped complete={run.state === "done"}/></div></div>}
        {run.error && <p className="cp-failed" role="alert">{run.error}</p>}
      </div>)}
    </div>
    {working && <p className="cp-thinking" role="status">{t("copilot.thinking")}</p>}
    {last && !saved && <>
      {proposal && <Card className="cp-notice-card">
        <p className="cp-notice-title"><Sparkles size={20} aria-hidden/><bdi>{proposal.name}</bdi></p>
        <p>{t(`copilot.personaHint.${proposal.persona}`)}</p>
        <div className="cp-card-actions">
          <Button icon={Check} variant="filled" disabled={working} onClick={() => void confirm()}>
            {t("copilot.setup.intro.confirm", { name: proposal.name, persona: t(`copilot.persona.${proposal.persona}`) })}
          </Button>
        </div>
      </Card>}
      <form className="cp-card-actions" onSubmit={event => void send(event)}>
        <TextField label={t("copilot.setup.intro.reply")} value={message} disabled={working} onChange={event => setMessage(event.target.value)}/>
        <Button type="submit" icon={Send} variant="tonal" disabled={working || !message.trim()}>{t("copilot.send")}</Button>
      </form>
    </>}
    {(failure || conversation.error) && <p role="alert">{failure || conversation.error}</p>}
  </section>;
}
