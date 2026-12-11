import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { Phone, Video } from "@open-workspace/client-core/ui/icons";
import type { InvitationView } from "@open-workspace/core/call";
import type { EventEnvelope } from "@open-workspace/core/event";
import { useSession } from "@open-workspace/client-core/account";
import { errorText } from "@open-workspace/client-core/shell";
import { Avatar, CALLS_SERVICE } from "./common";
import "./ringer.css";

export default function Ringer() {
  const session = useSession();
  return session?.principal && !session.servicesOff?.includes(CALLS_SERVICE) ? <IncomingCalls/> : null;
}

function IncomingCalls() {
  const t = useT();
  const [ringing, setRinging] = useState<InvitationView[]>([]);
  const [problem, setProblem] = useState("");
  const read = useCallback(() => {
    void callCapability<{ invitations: InvitationView[] }>("rtc.call.ringing", {}).then((answer) => setRinging(answer.invitations), () => undefined);
  }, []);
  useEffect(read, [read]);
  useLiveEvents(["rtc.invitation.*", "rtc.call.ended"], useCallback((_event: EventEnvelope) => read(), [read]), read);
  // A ringing call stops by itself when its time runs out, even if no event says so.
  useEffect(() => {
    if (!ringing.length) return;
    const next = Math.min(...ringing.map((entry) => entry.expiresAt)) - Date.now();
    const timer = setTimeout(read, Math.max(0, next) + 500);
    return () => clearTimeout(timer);
  }, [ringing, read]);
  const current = ringing.find((entry) => entry.call !== location.hash.split("?")[0].match(/^#\/meet\/call\/([^/]+)$/)?.[1]);
  const currentCall = current?.call;
  useEffect(() => {
    setProblem("");
    if (currentCall && "vibrate" in navigator) navigator.vibrate?.([400, 200, 400]);
  }, [currentCall]);
  if (!current) return null;
  const answer = async (accept: boolean) => {
    if (accept) { location.hash = `#/meet/call/${encodeURIComponent(current.call)}?answer=1`; setRinging([]); return; }
    try { await callCapability("rtc.call.answer", { call: current.call, accept: false }); } catch (error) { setProblem(errorText(error)); }
    read();
  };
  const name = current.invitedByName || t("meet.ring.incoming");
  return <div className="meet-incoming" role="alertdialog" aria-labelledby="mr-title" aria-describedby="mr-text">
    <Avatar id={current.invitedBy} name={name} picture={current.invitedByPicture} size={64}/>
    <div>
      <h2 id="mr-title">{name}</h2>
      <p id="mr-text">{t("meet.ring.incoming")}</p>
    </div>
    {problem && <p role="alert">{problem}</p>}
    <div className="meet-incoming-actions">
      <MaterialButton variant="outlined" icon={Phone} onClick={() => void answer(false)}>{t("meet.ring.decline")}</MaterialButton>
      <MaterialButton variant="filled-tonal" icon={Video} onClick={() => void answer(true)}>{t("meet.ring.accept")}</MaterialButton>
    </div>
  </div>;
}
