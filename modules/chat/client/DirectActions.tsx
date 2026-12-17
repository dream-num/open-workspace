import type { ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Block, EyeOff, Trash2 } from "@open-workspace/client-core/ui/icons";
import { useState } from "react";
import { chatApi } from "./api";
import { nameOf } from "./conversation-name";
import { Dialog } from "./Dialogs";

export type DirectAction = "hide" | "delete" | "block" | "unblock";
export type DirectRequest = { view: ConversationView; action: "block" | "delete" };

export function DirectActions({ view, home, onAction }: {
  view: ConversationView; home?: boolean; onAction(view: ConversationView, action: DirectAction): void;
}) {
  const t = useT();
  const block = view.blockedByMe ? "unblock" : "block";
  return <>
    {!home && (!view.peerDeparted || view.blockedByMe) &&
      <Button icon={Block} aria-haspopup={view.blockedByMe ? undefined : "dialog"} onClick={() => onAction(view, block)}>
        {t(view.blockedByMe ? "chat.dm.unblock" : "chat.dm.block")}
      </Button>}
    <Button icon={EyeOff} onClick={() => onAction(view, "hide")}>{t("chat.dm.hide")}</Button>
    {!home && <Button icon={Trash2} aria-haspopup="dialog" onClick={() => onAction(view, "delete")}>{t("chat.dm.delete")}</Button>}
  </>;
}

export function DirectConfirmation({ request, me, onClose, onDone }: {
  request: DirectRequest; me: string; onClose(): void; onDone(): void;
}) {
  const t = useT();
  const { view, action } = request;
  const name = nameOf(view, me, t);
  const deleting = action === "delete";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    if (busy) return;
    setBusy(true);
    try {
      if (deleting) await chatApi.clearHistory(view.id, true);
      else await chatApi.preference({ conversation: view.id, blocked: true });
      onDone();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog className={deleting ? "ch-delete-direct" : "ch-block-direct"}
    title={deleting ? t("chat.dm.deleteTitle") : t("chat.dm.blockTitle", { name })} onClose={() => { if (!busy) onClose(); }}>
    <p>{t(deleting ? "chat.dm.deleteHint" : "chat.dm.blockHint", { name })}</p>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <Button disabled={busy} onClick={onClose}>{t("chat.cancel")}</Button>
      <Button variant="filled" disabled={busy} onClick={() => void confirm()}>{t(deleting ? "chat.dm.confirmDelete" : "chat.dm.block")}</Button>
    </div>
  </Dialog>;
}
