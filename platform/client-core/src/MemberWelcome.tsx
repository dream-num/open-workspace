import { Suspense, useState } from "react";
import { invitationArrival, type InvitationArrival, type WorkspaceSummary } from "@open-workspace/core/organization";
import { invitationRoute } from "./account";
import { apps, turnedOff } from "./apps";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { SignInCard } from "./SignInCard";

/** The link has been consumed. A fresh check chooses the destination only when the member continues. */
export default function MemberWelcome({ workspace, name, servicesOff }: { workspace: WorkspaceSummary; name: string; servicesOff?: readonly string[] }) {
  const t = useT();
  const [opening, setOpening] = useState(false);
  async function enter() {
    setOpening(true);
    const arrival = await callCapability<InvitationArrival>(invitationArrival.id).catch(() => undefined);
    const route = invitationRoute(arrival?.workspace === workspace.id ? { workspace, destination: arrival.destination } : null, workspace.id);
    window.history.replaceState(null, "", window.location.pathname + "#" + route);
    window.location.reload();
  }
  return <SignInCard title={t("workspace.account.memberWelcome", { name })} lead={t("workspace.account.joinedOrganization", { organization: workspace.name })}>
    {apps().map(app => {
      const Intro = app.memberWelcome;
      return Intro && !turnedOff(app, servicesOff) ? <Suspense key={app.id} fallback={null}><Intro/></Suspense> : null;
    })}
    <button type="button" className="primary" disabled={opening} onClick={() => void enter()}>{t("workspace.account.enterWorkspace")}</button>
  </SignInCard>;
}
