import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { GroupAvatar } from "@open-workspace/client-core/people/GroupCard";
import { readCard } from "@open-workspace/client-core/people/directory";
import { useT } from "@open-workspace/client-core/i18n";
import { Avatar, useDirectoryEntries } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { Chip } from "@open-workspace/client-core/ui/Chip";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { UserMinus } from "@open-workspace/client-core/ui/icons";
import type { ExpandedGroupMember } from "@open-workspace/core/groups";
import type { GroupMember } from "@open-workspace/core/organization";
import { FormDialog } from "./shared";

/** Resolve only directory pictures in batches. Full cards are read on interaction. */
export function useGroupPictures(ids: string[]) {
  const people = useDirectoryEntries([...new Set(ids)].filter(id => !id.startsWith("external:")));
  return useMemo(() => new Map(people.map(person => [person.id, person.picture])), [people]);
}

export function GroupPerson({ id, name, picture, size = 32 }: { id: string; name: string; picture?: string; size?: number }) {
  const entry = { id, name, picture, kind: "person" as const };
  if (id.startsWith("external:")) {
    return <span className="og-external-author"><Avatar entry={{ ...entry, source: "external" }} size={size}/>{name}</span>;
  }
  return <PersonName key={id} id={id} entry={entry} defer className="og-group-person">
    <Avatar entry={entry} size={size}/>{name}
  </PersonName>;
}

/** The directory batches and caches cards by reader. Only resolve visible rows in a long list. */
export function useGroupCard(id: string, revision = 0) {
  const scope = sessionScope(useSession());
  const [loaded, setLoaded] = useState<{ scope?: string; card: Awaited<ReturnType<typeof readCard>> }>();
  useEffect(() => {
    if (!id || !scope) return;
    let active = true;
    void readCard(id).then(card => { if (active) setLoaded({ scope, card }); });
    return () => { active = false; };
  }, [id, revision, scope]);
  const card = loaded?.card;
  if (loaded?.scope === scope && card?.id === id && card.kind === "group") return card;
}

/** The icon opens the directory card while the name beside it remains a navigation link. */
export function GroupPreview({ group, size = 32, revision = 0 }: {
  group: { id: string; name: string; picture?: string }; size?: number; revision?: number;
}) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const card = useGroupCard(visible ? group.id : "", revision);
  useEffect(() => {
    if (visible) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [revision, visible]);
  return <PersonName key={revision} id={group.id} entry={group} defer className="og-group-preview">
    <span ref={ref} className="og-group-face"><GroupAvatar group={group.picture ? group : card ?? group} size={size}/></span>
    <span className="og-hidden">{t("organization.groups.preview", { name: group.name })}</span>
  </PersonName>;
}

export function MembershipView({ expanded, count, change }: {
  expanded: boolean; count?: number; change: (expanded: boolean) => void;
}) {
  const t = useT();
  return <div className="og-membership-view" role="group" aria-label={t("organization.groups.members")}>
    <Chip selected={!expanded} onClick={() => change(false)}>{t("organization.groups.app.directMembers")}</Chip>
    <Chip selected={expanded} onClick={() => change(true)}>
      {count === undefined ? t("organization.groups.app.expandedMembers") : t("organization.groups.expandedCount", { count })}
    </Chip>
  </div>;
}

type RosterProps = {
  query: string;
  groupPath: string;
  groupName: string;
  role?: (member: GroupMember) => ReactNode;
  remove?: (member: GroupMember) => Promise<unknown>;
  disabled?: (member: GroupMember) => boolean;
} & ({ expanded: true; members: ExpandedGroupMember[] } | { expanded: false; members: GroupMember[] });

export function GroupRoster({ members, expanded, query, groupPath, groupName, role, remove, disabled }: RosterProps) {
  const t = useT();
  const [removing, setRemoving] = useState<GroupMember>();
  const ids = expanded ? members.map(member => member.userId) : members.filter(member => member.kind === "user").map(member => member.id);
  const pictures = useGroupPictures(ids);
  const needle = query.trim().toLowerCase();
  const rows = members.filter(member => [member.name, member.email].some(value => value?.toLowerCase().includes(needle)));
  if (!rows.length) return <p className="og-roster-empty" role="status">{t(needle ? "organization.groups.noMatchingMembers" : "organization.groups.empty")}</p>;

  return <div className="og-roster">
    <table aria-label={t(expanded ? "organization.groups.app.expandedMembers" : "organization.groups.members")}>
      <thead><tr>
        <th>{t("organization.name")}</th>
        <th>{t("organization.email")}</th>
        <th>{t(expanded ? "organization.groups.app.membershipSource" : "organization.groups.kind")}</th>
        {!expanded && role && <th>{t("organization.role")}</th>}
        {!expanded && remove && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
      </tr></thead>
      <tbody>{rows.map(member => {
        const direct = "kind" in member;
        const id = direct ? member.id : member.userId;
        const nested = direct && member.kind === "group";
        return <tr key={direct ? `${member.kind}:${id}` : id}>
          <td>{nested
            ? <span className="og-nested-group">
                <GroupPreview group={member}/>
                <a className="og-link" href={groupPath + encodeURIComponent(id)}>{member.name}</a>
              </span>
            : <GroupPerson id={id} name={member.name} picture={pictures.get(id)}/>}</td>
          <td className="og-roster-email">{member.email ?? "—"}</td>
          {direct ? <>
            <td><span className="og-dept-badge">{t(`organization.groups.kind.${member.kind}`)}</span></td>
            {role && <td>{nested ? "—" : role(member)}</td>}
            {remove && <td className="og-roster-actions">
              <IconButton icon={UserMinus} size="sm" disabled={disabled?.(member)}
                label={t("organization.groups.removeName", { name: member.name })} onClick={() => setRemoving(member)}/>
            </td>}
          </> : <td><div className="og-chip-list">
            {member.direct && <span className="og-dept-badge primary">{t("organization.groups.app.direct")}</span>}
            {member.viaGroups.map(via => <PersonName key={via.id} id={via.id} entry={via} defer>
              <span className="og-dept-badge">{t("organization.groups.app.viaGroup", { name: via.name })}</span>
            </PersonName>)}
          </div></td>}
        </tr>;
      })}</tbody>
    </table>
    {removing && remove && <FormDialog title={t("organization.groups.removeName", { name: removing.name })}
      action={t("organization.groups.remove")} destructive onClose={() => setRemoving(undefined)} onSubmit={() => remove(removing)}>
      <p>{t("organization.groups.removeImpact", { group: groupName })}</p>
    </FormDialog>}
  </div>;
}
