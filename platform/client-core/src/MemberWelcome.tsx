import { useCallback, useEffect, useRef, useState } from "react";
import type { Session } from "@open-workspace/core/api";
import { invitationArrival, type InvitationArrival, type WorkspaceSummary } from "@open-workspace/core/organization";
import { expectPartnerArrival, invitationRoute, sessionEnded, sessionScope } from "./account";
import { callCapability } from "./capabilities";
import { PersonalOnboarding } from "./onboarding";

/** The link has been consumed. A fresh check chooses the destination only when the member continues. */
export default function MemberWelcome({ workspace, scope, who }: {
  workspace: WorkspaceSummary;
  scope: string;
  who: Session;
}) {
  const [opening, setOpening] = useState(false);
  const visit = useRef(0);

  useEffect(() => {
    // A pending lazy route can hide this screen before React unmounts it. Changing the address still ends the visit.
    const leave = () => { visit.current++; setOpening(false); };
    window.addEventListener("hashchange", leave);
    return () => { visit.current++; window.removeEventListener("hashchange", leave); };
  }, []);

  const enter = useCallback(async () => {
    const current = ++visit.current;
    setOpening(true);
    const arrival = await callCapability<InvitationArrival>(invitationArrival.id).catch(() => undefined);
    const here = () => visit.current === current && window.location.hash === "#/welcome/" + encodeURIComponent(workspace.id);
    if (!here()) return;
    // The request can outlive a navigation or a sign-in in another tab. Only this same welcome may navigate.
    const fresh = await sessionEnded();
    if (!here()) return;
    if (sessionScope(fresh) !== scope || (arrival && arrival.workspace !== workspace.id)) {
      setOpening(false);
      return;
    }
    const route = invitationRoute(arrival ? { workspace, destination: arrival.destination } : null, workspace.id);
    if (arrival?.destination) expectPartnerArrival();
    window.history.replaceState(null, "", window.location.pathname + "#" + route);
    window.location.reload();
  }, [scope, workspace]);

  return <PersonalOnboarding
    scope={scope}
    workspace={workspace}
    who={who}
    mode="welcome"
    onExit={enter}
    exiting={opening}
  />;
}
