import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { appById } from "@open-workspace/client-core/apps";
import { useSession } from "@open-workspace/client-core/account";
import { personActions } from "@open-workspace/client-core/people/PersonCard";
import { CalendarDays, Mail, MessagesSquare, Video } from "@open-workspace/client-core/ui/icons";
import type { Contact } from "@open-workspace/contacts-contracts";
import type { AddressBookCard } from "@open-workspace/core/address-book";

export function ContactActions({ person, onError }: { person: Contact; onError(error: unknown): void }) {
  const t = useT(), session = useSession();
  const [member, setMember] = useState<AddressBookCard>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setMember(undefined);
    if (person.emails.length) void callCapability<{ entries: AddressBookCard[] }>("contacts.addressbook.resolve", { emails: person.emails })
      .then(({ entries }) => { if (live) setMember(entries.find(entry => entry.kind === "person" && entry.source === "directory" && (!entry.memberState || entry.memberState === "active"))); }, () => undefined);
    return () => { live = false; };
  }, [person]);
  const card = { id: member?.id ?? person.id, kind: "person" as const, name: person.name.full, email: person.emails[0] };
  const offered = personActions(card, session?.servicesOff);
  const canCall = !!member && !!appById("meet") && !session?.servicesOff?.includes("meet");
  return <div className="ct-shortcuts">{([
    ["mail", Mail, "contacts.email"], ["calendar", CalendarDays, "contacts.schedule"], ["chat", MessagesSquare, "contacts.chat"], ["meet", Video, "contacts.video"],
  ] as const).map(([service, Icon, label]) => {
    const action = offered.find(item => item.service === service && !item.available);
    const enabled = service === "meet" ? canCall : !!action && (service !== "chat" || !!member);
    return <button key={service} disabled={busy || !enabled} title={enabled ? t(label) : t("contacts.unavailable")} onClick={async () => {
      setBusy(true);
      try {
        if (service === "meet" && member) {
          const result = await callCapability<{ call: { id: string } }>("meet.call.start", { users: [member.id] });
          location.hash = "#/meet/call/" + encodeURIComponent(result.call.id);
        } else await action?.run(card);
      } catch (cause) { onError(cause); } finally { setBusy(false); }
    }}><span><Icon size={20}/></span>{t(label)}</button>;
  })}</div>;
}
