import { useEffect, useRef, useState } from "react";
import type { HeldSend, SendOutcome } from "@open-workspace/mail-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";
import type { Draft } from "./drafts";

export interface PendingSend { receipt: HeldSend; draft: Draft }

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
  const { draft, receipt } = pending;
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
        const result = await mailApi.heldStatus(draft.from, receipt.send);
        if (!active) return;
        if (result.uncertain) { setUncertain(true); return; }
        if (result.outcome || result.error || result.state === "cancelled") {
          actions.current.ended(result.outcome, result.error);
          return;
        }
      } catch (failure) {
        if (!active) return;
        if ((failure as { code?: string }).code === "forbidden") { actions.current.ended(undefined, errorText(failure)); return; }
      }
      if (active) timer = window.setTimeout(check, 1500);
    };
    timer = window.setTimeout(check, Math.max(0, expires.current - performance.now()));
    return () => { active = false; clearTimeout(timer); };
  }, [draft.from, receipt, uncertain]);
  async function undo() {
    if (busy) return;
    setBusy(true);
    try {
      await mailApi.undo(draft.from, receipt.send);
      actions.current.restored();
    } catch (failure) {
      actions.current.dismiss();
      // A lost cancellation response can still mean the worker was stopped.
      try {
        const state = await mailApi.heldStatus(draft.from, receipt.send);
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
      try { await mailApi.retryHeld(draft.from, receipt.send); setUncertain(false); }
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
