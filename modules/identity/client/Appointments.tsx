import { displayDate } from "@open-workspace/client-core/model";
import { useEffect, useState } from "react";
import { callCapability, capabilityLabel } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { embedded, UserText } from "@open-workspace/client-core/text";
import { ClipboardList } from "@open-workspace/client-core/ui/icons";

/*
 * Appointments in My agents (AX1; AGH-005, AGP-041): where the person's agent acts for them in one meeting or one Chat
 * space, in which role, what it does there without asking, what it asks first and what it never does, and when it
 * ends; revoking one stops it from its next act (identity.delegation.list and .revoke,
 * modules/identity/server/delegation-capabilities.ts). It is one card more of the page, in the same form as an app's
 * permissions (docs/ui/sign-in.md, "My agents").
 */

/** An appointment as identity.delegation.list gives it. */
interface Appointment {
  id: string;
  place: { type: string; id: string };
  placeName?: string;
  role: string;
  agent: { id: string; name: string };
  source: string;
  expiresAt?: number;
  endedAt?: number;
  ended?: string;
  inForce: boolean;
  acts: { capability: string; list: "free" | "ask" | "never"; description?: string }[];
}

function Row({ appointment, here, attempt }: { appointment: Appointment; here: boolean; attempt(work: () => Promise<unknown>): void }) {
  const t = useT();
  const locale = useLocale();
  const date = (value: number) => displayDate(value, locale, { dateStyle: "medium", timeStyle: "short" });
  const list = (items: string[]) => new Intl.ListFormat(locale, { type: "conjunction" }).format(items);
  // A place the reader may not see by name is told by its kind.
  const place = appointment.placeName ? embedded(appointment.placeName) : t(`identity.agents.appointment.place.${appointment.place.type}`);
  const ends = appointment.endedAt !== undefined ? t("identity.agents.appointment.ended", { date: date(appointment.endedAt), reason: appointment.ended ?? "other" })
    : appointment.expiresAt === undefined ? t("identity.agents.untilRevoked") : t("identity.agents.ends", { date: date(appointment.expiresAt) });
  const lists = (["free", "ask", "never"] as const).map((which) => [which, appointment.acts.filter((act) => act.list === which).map((act) => act.description ?? capabilityLabel(t, act.capability))] as const)
    .filter(([, acts]) => acts.length);
  return <li className="ma-item" data-appointment={appointment.id}>
    <div>
      <strong><UserText>{t("identity.agents.appointment.title", { role: appointment.role, place })}</UserText></strong>
      <span>{[t("identity.agents.appointment.source", { source: appointment.source }), ends].join(" · ")}</span>
      {lists.map(([which, acts]) => <span key={which}><UserText>{t(`identity.agents.appointment.${which}`, { acts: list(acts) })}</UserText></span>)}
    </div>
    {appointment.inForce && here && <div className="ma-item-actions">
      <button type="button" className="text-button" aria-label={t("identity.agents.revokeOf", { agent: embedded(appointment.agent.name), place })}
        onClick={() => attempt(() => callCapability("identity.delegation.revoke", { delegation: appointment.id }))}>{t("identity.agents.revoke")}</button>
    </div>}
  </li>;
}

/** The card, shown only where the person has an appointment, in force or ended lately. `revision` reads it again. */
export function Appointments({ revision, attempt }: { revision: number; attempt(work: () => Promise<unknown>): void }) {
  const t = useT();
  const [appointments, setAppointments] = useState<Appointment[]>();
  useEffect(() => {
    let active = true;
    // Where nothing keeps appointments, or the person may not read them here, the card is not shown.
    callCapability<{ appointments: Appointment[] }>("identity.delegation.list").then((found) => { if (active) setAppointments(found.appointments); }, () => { if (active) setAppointments([]); });
    return () => { active = false; };
  }, [revision]);
  if (!appointments?.length) return null;
  const live = appointments.filter((each) => each.inForce);
  const ended = appointments.filter((each) => !each.inForce);
  return <section className="ca-card" aria-labelledby="ma-appointments">
    <header><ClipboardList size={24}/><div><h2 id="ma-appointments">{t("identity.agents.appointments")}</h2><p>{t("identity.agents.appointmentsLead")}</p></div></header>
    {live.length > 0 && <ul className="ma-items" aria-label={t("identity.agents.appointments")}>
      {live.map((each) => <Row key={each.id} appointment={each} here attempt={attempt}/>)}
    </ul>}
    {ended.length > 0 && <details className="ca-row ma-ended">
      <summary>{t("identity.agents.appointmentsEnded", { count: ended.length })}</summary>
      <ul className="ma-items">{ended.map((each) => <Row key={each.id} appointment={each} here={false} attempt={attempt}/>)}</ul>
    </details>}
  </section>;
}
