import { useEffect, useRef, useState } from "react";
import type { HeldSend, SendOutcome } from "@open-workspace/mail-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";
import type { Draft } from "./drafts";

export interface PendingSend { receipt: HeldSend; mailbox: string; draft?: Draft; draftId?: string }

/** Only receipts survive a closed tab. Mail content stays in the provider draft. */
export function pendingSends(storage: Storage, owner: string) {
  const prefix = "ow-mail.outbox." + encodeURIComponent(owner) + ".";
  return {
    read(): PendingSend[] {
      const found: PendingSend[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (!key?.startsWith(prefix)) continue;
        try {
          const { mailbox, receipt, draftId } = JSON.parse(storage.getItem(key) ?? "null");
          if (typeof mailbox === "string" && typeof receipt?.send === "string" && key === prefix + receipt.send)
            found.push({ mailbox, receipt: { ...receipt, remainingMs: 0 }, ...(typeof draftId === "string" ? { draftId } : {}) });
        } catch { /* Ignore an incomplete receipt from an older tab. */ }
      }
      return found;
    },
    put(mailbox: string, receipt: HeldSend, draftId?: string) {
      try { storage.setItem(prefix + receipt.send, JSON.stringify({ mailbox, receipt, ...(draftId ? { draftId } : {}) })); } catch { /* This tab still tracks delivery. */ }
    },
    remove(send: string) { storage.removeItem(prefix + send); },
  };
}

export function UndoSend({ pending, visible, inMailbox, dismiss, restored, ended, problem }: {
  pending: PendingSend; visible: boolean; inMailbox: boolean; dismiss: () => void; restored: () => void;
  problem: (message: string) => void; ended: (outcome?: SendOutcome, error?: string) => void;
}) {
  const t = useT();
  const bar = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const actions = useRef({ dismiss, restored, ended, problem });
  actions.current = { dismiss, restored, ended, problem };
  const { mailbox, receipt } = pending;
  const expires = useRef(performance.now() + receipt.remainingMs);
  useEffect(() => {
    if (!visible) return;
    function outside(event: Event) {
      if (!bar.current?.contains(event.target as Node)) actions.current.dismiss();
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape") actions.current.dismiss();
      else if (event.key === "Enter" || event.key === " " || event.key.length === 1) outside(event);
    }
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("hashchange", dismiss);
    const timer = window.setTimeout(() => actions.current.dismiss(), Math.max(0, expires.current - performance.now()));
    return () => {
      clearTimeout(timer);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("hashchange", dismiss);
    };
  }, [visible, receipt]);
  useEffect(() => {
    if (uncertain) return;
    let active = true;
    let timer: number;
    const check = async () => {
      try {
        const result = await mailApi.heldStatus(mailbox, receipt.send);
        if (!active) return;
        if (result.uncertain) { setUncertain(true); return; }
        if (result.outcome || result.error || result.state === "cancelled") {
          actions.current.ended(result.outcome, result.error);
          return;
        }
      } catch (failure) {
        if (!active) return;
        const code = (failure as { code?: string }).code;
        if (code === "not_found") { actions.current.ended(); return; }
        if (code === "forbidden" || code === "unauthenticated") { actions.current.problem(errorText(failure)); return; }
      }
      if (active) timer = window.setTimeout(check, 1500);
    };
    timer = window.setTimeout(check, Math.max(0, expires.current - performance.now()));
    return () => { active = false; clearTimeout(timer); };
  }, [mailbox, receipt, uncertain]);
  async function undo() {
    if (busy) return;
    setBusy(true);
    try {
      await mailApi.undo(mailbox, receipt.send);
      actions.current.restored();
    } catch (failure) {
      actions.current.dismiss();
      // A lost cancellation response can still mean the worker was stopped.
      try {
        const state = await mailApi.heldStatus(mailbox, receipt.send);
        if (state.state === "cancelled") { actions.current.restored(); return; }
      } catch { /* The original refusal is the reason the user needs. */ }
      setBusy(false);
      actions.current.problem(errorText(failure));
    }
  }
  if (uncertain && inMailbox) return <div className="ml-notice">
    <span role="status">{t("mail.web.checkDelivery")}</span>
    <button type="button" className="ml-text-button" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await mailApi.retryHeld(mailbox, receipt.send); setUncertain(false); }
      catch (failure) { actions.current.problem(errorText(failure)); }
      finally { setBusy(false); }
    }}>{t("mail.compose.tryAgain")}</button>
  </div>;
  if (!visible) return null;
  return <div className="ml-send-snackbar" ref={bar}>
    <span role="status">{t("mail.web.sent")}</span>
    <button type="button" className="ml-snackbar-action" onClick={() => void undo()} disabled={busy}>{t("mail.web.undo")}</button>
    <button type="button" className="ml-snackbar-dismiss" onClick={dismiss} aria-label={t("mail.web.dismiss")}><X size={18} aria-hidden="true"/></button>
  </div>;
}
