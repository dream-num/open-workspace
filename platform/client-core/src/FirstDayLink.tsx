import { useEffect, useState } from "react";
import type { Session } from "@open-workspace/core/api";
import { peopleCapabilities, type DirectoryCard } from "@open-workspace/core/people";
import { administers } from "@open-workspace/core/organization";
import { firstDaySampleCapabilities, type FirstDaySamples } from "@open-workspace/core/setup";
import { LoadingBar } from "./ui/LoadingBar";
import { sessionEnded, sessionScope, switchWorkspace } from "./account";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { PeoplePicker } from "./people/PeoplePicker";
import { PersonCard } from "./people/PersonCard";
import { SignInCard } from "./SignInCard";

function Colleague({ id }: { id: string }) {
  const t = useT();
  const [card, setCard] = useState<DirectoryCard | null>();
  useEffect(() => {
    let active = true;
    void callCapability<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: [id] })
      .then(({ people }) => { if (active) setCard(people.find(person => person.id === id) ?? null); },
        () => { if (active) setCard(null); });
    return () => { active = false; };
  }, [id]);
  return card ? <PersonCard card={card}/> : card === null ? <p role="status">{t("workspace.people.unknown")}</p>
    : <LoadingBar label={t("workspace.people.searching")}/>;
}

/** A welcome message can be opened on another device or while a different organization is active. */
export default function FirstDayLink({ session, route }: { session: Session; route: string }) {
  const t = useT();
  const [, , encoded, action] = route.split("/");
  let workspace: string | undefined;
  try { workspace = decodeURIComponent(encoded ?? ""); } catch { /* An invalid address has no matching membership. */ }
  const member = session.workspaces?.find(entry => entry.id === workspace);
  const current = member && session.principal?.workspace?.id === member.id;
  const scope = sessionScope(session);
  const [person, setPerson] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!current || !member) return;
    let active = true;
    const go = (hash: string) => { if (active && window.location.hash === "#" + route) window.location.replace(hash); };
    if (action === "home") go("#/");
    if (action === "people" && administers(member.role)) go("#/admin/p/organization.users");
    if (action === "guide") {
      void callCapability<FirstDaySamples>(firstDaySampleCapabilities.get.id).then(async sample => {
        if (sample.guide && active && window.location.hash === "#" + route && sessionScope(await sessionEnded()) === scope) go("#/file/" + encodeURIComponent(sample.guide));
      }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [action, current, member?.id, member?.role, route, scope]);
  if (!member || !["guide", "people", "home"].includes(action)) return <SignInCard title={t("workspace.firstDay.unavailable")}><a href="#/">{t("workspace.backToFiles")}</a></SignInCard>;
  if (!current) return <SignInCard title={t("workspace.switchOrganization")} lead={member.name}>
    <button type="button" disabled={opening} onClick={() => { setOpening(true); void switchWorkspace(member.id, true).catch(() => { setOpening(false); setError(true); }); }}>
      {t("workspace.openName", { name: member.name })}
    </button>{error && <p role="alert">{t("workspace.firstDay.unavailable")}</p>}
  </SignInCard>;
  if (action === "people" && !administers(member.role)) return <SignInCard title={t("workspace.firstDay.findColleague")} lead={member.name}>
    <PeoplePicker label={t("workspace.firstDay.findColleague")} placeholder={t("workspace.firstDay.findColleague")} kinds={["person"]} onPick={entry => setPerson(entry.id)}/>
    {person && <Colleague key={person} id={person}/>}
    <a href="#/">{t("workspace.backToFiles")}</a>
  </SignInCard>;
  if (action !== "guide") return <main><LoadingBar label={t("workspace.openingYourWorkspace")}/></main>;
  return <SignInCard title={t("workspace.firstDay.guide")} lead={member.name}>
    <p>{t("workspace.firstDay.guideText")}</p><a href="#/files">{t("workspace.backToFiles")}</a>
  </SignInCard>;
}
