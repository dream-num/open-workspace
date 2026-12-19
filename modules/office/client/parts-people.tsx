import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import type { Subject } from "@open-workspace/core/access";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { Users, X } from "@open-workspace/client-core/ui/icons";
import "./parts.css";

/*
 * Whom a protected part names, chosen with the workspace's one picker of people (PEO-003), in the editors' own panels
 * (parts-ui.tsx) and in File › Protected parts (ProtectedParts.tsx).
 */

export interface NamedSubject { subject: Subject; name: string; picture?: string }

const keyOf = (subject: Subject) => "id" in subject ? `${subject.kind}:${subject.id}` : subject.kind;
const pickedSubject = (entry: PickerEntry): Subject => ({ kind: entry.kind === "group" ? "group" : "user", id: entry.id });

export function PartPeople({ named, among, maker, disabled, onAdd, onRemove }: {
  named: NamedSubject[];
  /** Who has the file already, whom the picker offers first. */
  among?: string[];
  /** Who protected the part: it stays theirs, so they are not taken off. */
  maker?: string;
  disabled?: boolean;
  onAdd?: (picked: NamedSubject) => void;
  onRemove?: (named: NamedSubject) => void;
}) {
  const t = useT();
  return <div className="part-people">
    {onAdd && <PeoplePicker label={t("office.parts.addPeople")} placeholder={t("office.parts.addPeople")} kinds={["person", "group"]} among={among} disabled={disabled}
      exclude={named.flatMap(({ subject }) => "id" in subject ? [subject.id] : [])} onPick={(entry) => onAdd({ subject: pickedSubject(entry), name: entry.name, picture: entry.picture })}/>}
    {named.length > 0
      ? <ul aria-label={t("office.parts.named")}>{named.map((entry) => <li key={keyOf(entry.subject)}>
        {entry.subject.kind === "user" ? <PersonChip id={entry.subject.id} name={entry.name} picture={entry.picture} size={24} avatarOnly defer/> : <span className="part-people-set" aria-hidden="true"><Users size={16}/></span>}
        <span className="part-people-name">{entry.subject.kind === "members" ? t("office.parts.everyone") : entry.name}</span>
        {onRemove && !(entry.subject.kind === "user" && entry.subject.id === maker) && <button type="button" className="icon-button" disabled={disabled} aria-label={t("office.parts.removePerson", { name: entry.name })} onClick={() => onRemove(entry)}><X size={16}/></button>}
      </li>)}</ul>
      : <p className="parts-hint">{t("office.parts.namesNobody")}</p>}
    {onAdd && <p className="parts-hint">{t("office.parts.peopleHint")}</p>}
  </div>;
}
