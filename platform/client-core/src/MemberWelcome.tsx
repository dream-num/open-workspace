import { Suspense, useEffect, useRef, useState } from "react";
import { invitationArrival, memberWelcome, type InvitationArrival, type MemberWelcomeView, type WorkspaceSummary } from "@open-workspace/core/organization";
import { expectPartnerArrival, invitationRoute, sessionEnded, sessionScope } from "./account";
import { apps, turnedOff } from "./apps";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { SignInCard } from "./SignInCard";

/** The link has been consumed. A fresh check chooses the destination only when the member continues. */
export default function MemberWelcome({ workspace, name, scope, servicesOff }: { workspace: WorkspaceSummary; name: string; scope: string; servicesOff?: readonly string[] }) {
  const t = useT();
  const [opening, setOpening] = useState(false);
  const [welcome, setWelcome] = useState<{ scope: string; data: MemberWelcomeView }>();
  const intro = welcome?.scope === scope && welcome.data.workspace === workspace.id ? welcome.data : undefined;
  useEffect(() => {
    let current = true;
    setWelcome(undefined);
    void callCapability<MemberWelcomeView>(memberWelcome.id).then(result => {
      if (current && result.workspace === workspace.id) setWelcome({ scope, data: result });
    }).catch(() => {});
    return () => { current = false; };
  }, [workspace.id, scope]);
  const visit = useRef(0);
  useEffect(() => {
    // A pending lazy route can hide this screen before React unmounts it. Changing the address still ends the visit.
    const leave = () => { visit.current++; setOpening(false); };
    window.addEventListener("hashchange", leave);
    return () => { visit.current++; window.removeEventListener("hashchange", leave); };
  }, []);
  async function enter() {
    const current = ++visit.current;
    setOpening(true);
    const arrival = await callCapability<InvitationArrival>(invitationArrival.id).catch(() => undefined);
    const here = () => visit.current === current && window.location.hash === "#/welcome/" + encodeURIComponent(workspace.id);
    if (!here()) return;
    // The request can outlive a navigation or a sign-in in another tab. Only this same welcome may navigate.
    const fresh = await sessionEnded();
    if (!here()) return;
    if (sessionScope(fresh) !== scope || arrival && arrival.workspace !== workspace.id) { setOpening(false); return; }
    const route = invitationRoute(arrival ? { workspace, destination: arrival.destination } : null, workspace.id);
    if (arrival?.destination) expectPartnerArrival();
    window.history.replaceState(null, "", window.location.pathname + "#" + route);
    window.location.reload();
  }
  return <SignInCard title={t("workspace.account.memberWelcome", { name })} lead={t("workspace.account.joinedOrganization", { organization: workspace.name })}>
    {intro && <>
      {intro.line && <p>{intro.line}</p>}
      {intro.skills.length > 0 && <section aria-label={t("workspace.account.organizationSkills")}>
        <h2>{t("workspace.account.organizationSkills")}</h2>
        <ul>{intro.skills.map(skill => <li key={skill.id}><strong>{skill.name}</strong> · {skill.description}</li>)}</ul>
      </section>}
    </>}
    {apps().map(app => {
      const Intro = app.memberWelcome;
      return Intro && !turnedOff(app, servicesOff) ? <Suspense key={app.id} fallback={null}><Intro/></Suspense> : null;
    })}
    <button type="button" className="primary" disabled={opening} onClick={() => void enter()}>{t("workspace.account.enterWorkspace")}</button>
  </SignInCard>;
}
