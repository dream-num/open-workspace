import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EmbeddedPageProps } from "@open-workspace/client-core/apps";
import { inCall } from "@open-workspace/client-core/capture/call-presence";
import { canFloat, floatingWindow, openFloating, type Floating } from "@open-workspace/client-core/floating";
import { formFactor } from "@open-workspace/client-core/form-factor";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { floatingChoice } from "./call/floating-choice";
import { keptCall, roomKey } from "./call/kept";
import "./mini-call.css";

// Opening a conversation should not load Meet's page or media code until someone wants the call.
const KeptRoom = lazy(() => import("./Meet").then(module => ({ default: module.KeptRoom })));
let answer: ((id: string) => void) | undefined;

/** The workspace's ringer can offer an accepted call to the conversation currently on screen. */
export function answerInWindow(id: string) {
  if (!answer || formFactor() === "mobile") return false;
  answer(id);
  return true;
}

export default function CallWindow({ base, route }: EmbeddedPageProps) {
  const [accepted, setAccepted] = useState<string>();
  const [dismissed, setDismissed] = useState(false);
  const dismiss = useCallback(() => setDismissed(true), []);
  useLayoutEffect(() => {
    const accept = (id: string) => { setAccepted(id); setDismissed(false); };
    answer = accept;
    return () => { if (answer === accept) answer = undefined; };
  }, []);
  if (dismissed || (!accepted && route === base)) return null;
  const id = accepted ?? (route.startsWith(base + "/") ? route.slice(base.length + 1) : undefined);
  return <RequestedCall key={accepted} id={id} answer={!!accepted} dismiss={dismiss}/>;
}

/** A start click arrives before the call has an id. Hold the browser window until the kept room can take it. */
function RequestedCall({ id, answer, dismiss }: { id?: string; answer: boolean; dismiss(): void }) {
  const t = useT();
  const [opening, setOpening] = useState<Floating | null>();
  const pending = useRef<Floating | undefined>(undefined);
  const [request] = useState(() => {
    if (!canFloat() || floatingWindow() || floatingChoice.get() !== "always") return false;
    return !inCall() || (!!id && keptCall.get()?.key === roomKey("call", id));
  });
  useLayoutEffect(() => {
    if (!request) return;
    let cancelled = false;
    void openFloating({ width: 340, height: 280 }).then(opened => {
      if (cancelled) { if (!("problem" in opened)) opened.close(); return; }
      if ("problem" in opened) { setOpening(null); return; }
      pending.current = opened;
      setOpening(opened);
      void opened.closed.then(() => {
        if (pending.current === opened) { pending.current = undefined; setOpening(null); }
      });
    });
    return () => { cancelled = true; pending.current?.close(); };
  }, [request]);
  const takeFloating = useCallback(() => {
    const opened = pending.current;
    pending.current = undefined;
    setOpening(null);
    return opened;
  }, []);
  if (request && opening === undefined) return null;
  return <>
    {opening && createPortal(<div className="mc-float mc-float-loading" role="status">{t("meet.room.joining")}</div>, opening.document.body)}
    {id && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <div className="meet mc-window" role="region" aria-label={t("meet.mini.region")} hidden={!!opening}>
        <KeptRoom kind="call" id={id} answer={answer} phone={false} dismiss={dismiss} takeFloating={opening ? takeFloating : undefined}/>
      </div>
    </Suspense>}
  </>;
}
