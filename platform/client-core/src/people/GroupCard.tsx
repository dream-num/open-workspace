import { useState, type ReactNode } from "react";
import type { DirectoryCard, GroupCardMember } from "@open-workspace/core/people";
import { useT } from "../i18n";
import { Copy, ShieldCheck } from "../ui/icons";
import { Avatar } from "./DirectoryAvatar";
import { useComponent } from "../ui/useComponent";
import { conversationAvatar, personActions } from "./actions";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

/*
 * The group card (PEO-009, PAT-11): wherever a group is named, in a picker's choice, a mention, a share, an invitation
 * or on a person's card, hovering or focusing its name shows this card, beside the person card (PEO-002). It shows what
 * organization.people.get answers for the reader: the group's name, address, description and size; its members, a held
 * group's members under that group, and who administers it, where the organization lets the reader see them; the
 * actions the installed apps put on a group's card (message its members, mail it, invite it); and, to someone who
 * administers the group, a link to its page in Admin. Nobody changes a group from here: the card only reads.
 *
 * Google's group hover card was not measured; the card uses the person card's measures and the pack's tokens
 * (docs/ui/README.md, "People").
 */

/** Where a group is administered: its page in Admin › Directory › Groups. */
export const groupAdminHref = (id: string) => `#/admin/p/organization.groups/${encodeURIComponent(id)}`;

/** The card has already been filtered for this reader. Never expand membership to build the collage. */
export function GroupAvatar({ group, size }: {
  group: Pick<DirectoryCard, "id" | "name" | "picture" | "members">; size: number;
}) {
  const Collage = useComponent(group.picture || group.members?.length ? conversationAvatar() : undefined);
  const people = new Map<string, GroupCardMember>();
  function collect(members: GroupCardMember[]) {
    for (const member of members) {
      if (people.size >= 9) break;
      if (member.kind === "person") people.set(member.id, member);
      else if (member.members) collect(member.members);
    }
  }
  if (!group.picture && group.members) collect(group.members);
  if (Collage && (group.picture || people.size)) return <Collage size={size} conversation={{
    id: group.id, name: group.name, kind: "group", avatarUrl: group.picture, avatarPeople: [...people.values()],
  }}/>;
  // Chat is optional. Keep a small collage in installations without its renderer.
  if (Collage === null && people.size) {
    const tile = people.size === 1 ? size : Math.floor(size / 2);
    return <span aria-hidden style={{ display: "flex", flexWrap: "wrap", alignContent: "center", justifyContent: "center", width: size, height: size }}>
      {[...people.values()].slice(0, 4).map(person => <Avatar key={person.id} entry={person} size={tile}/>)}
    </span>;
  }
  return <Avatar entry={{ ...group, kind: "group" }} size={size}/>;
}

type MemberName = (member: GroupCardMember, identity: ReactNode) => ReactNode;

/** The portrait and name open one card, including for members of a nested group. */
function Members({ members, label, name }: { members: GroupCardMember[]; label: string; name?: MemberName }) {
  const t = useT();
  const identity = (member: GroupCardMember) => <>
    {member.kind === "group" ? <GroupAvatar group={member} size={24}/> : <Avatar entry={member} size={24}/>}
    <span className="gc-name">{member.name}</span>
  </>;
  return <ul className="gc-members" aria-label={label}>
    {members.map((member) => <li key={`${member.kind}:${member.id}`}>
      <span className="gc-member">
        {name ? name(member, identity(member)) : identity(member)}
        {member.guest && <span className="pc-mark">{t("workspace.people.guest")}</span>}
        {member.kind === "group" && <span className="gc-count">{t("workspace.people.members", { count: member.memberCount ?? 0 })}</span>}
      </span>
      {member.members && member.members.length > 0
        && <Members members={member.members} label={t("workspace.people.membersOf", { name: member.name })} name={name}/>}
    </li>)}
  </ul>;
}

// Only the scope of a system-managed group is translated. A user can give a regular group the same suffix.
export function groupDisplayName(card: Pick<DirectoryCard, "name" | "groupKind" | "includeDescendants">, t: ReturnType<typeof useT>) {
  if (card.groupKind !== "department" || card.includeDescendants === undefined) return card.name;
  const suffix = card.includeDescendants ? " and below" : " (direct only)";
  if (!card.name.endsWith(suffix)) return card.name;
  const department = card.name.slice(0, -suffix.length);
  return t(card.includeDescendants ? "workspace.people.departmentSubtree" : "workspace.people.departmentDirect", { department });
}

function groupDescription(card: DirectoryCard, t: ReturnType<typeof useT>) {
  if (card.groupKind !== "department" || !card.description || card.includeDescendants === undefined) return card.description;
  const path = card.includeDescendants
    ? /^Automatic department group for (.+) and sub-departments\.$/.exec(card.description)?.[1]
    : /^Automatic department group for direct members of (.+)\.$/.exec(card.description)?.[1];
  if (!path) return card.description;
  return t(card.includeDescendants ? "workspace.people.subtreeDescription" : "workspace.people.directDescription", { path });
}

/** The card's content, for a group's card already read. */
export function GroupCard({ card, name }: { card: DirectoryCard; name?: MemberName }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const offered = personActions(card);
  return <div className="pc-card gc-card">
    <div className="pc-head">
      <GroupAvatar group={card} size={64}/>
      <div className="pc-names">
        <strong className="pc-name">{groupDisplayName(card, t)}</strong>
        {card.email && <span className="pc-line">{card.email}</span>}
        <span className="pc-line">{t("workspace.people.members", { count: card.memberCount ?? 0 })}</span>
      </div>
    </div>
    {card.description && <p className="pc-line gc-description">{groupDescription(card, t)}</p>}
    {card.membersVisible === false
      ? <p className="pc-line gc-hidden">{t("workspace.people.membersHidden")}</p>
      : card.members && (card.members.length
        ? <Members members={card.members} label={t("workspace.people.groupMembers")} name={name}/>
        : <p className="pc-line">{t("workspace.people.noMembers")}</p>)}
    {card.membersMore && <p className="pc-line">{t("workspace.people.moreMembers")}</p>}
    {(offered.length > 0 || card.email || card.administers) && <div className="pc-actions">
      {offered.map((action) => {
        const Icon = action.icon;
        return <button key={action.id} type="button" className="pc-action" onClick={() => action.run(card)}>{Icon && <Icon size={20}/>}{t(action.label)}</button>;
      })}
      {card.email && <button type="button" className="pc-action" onClick={() => { void navigator.clipboard?.writeText(card.email!).then(() => setCopied(true), () => undefined); }}>
        <Copy size={20}/>{copied ? t("workspace.people.copied") : t("workspace.people.copyEmail")}</button>}
      {/* Changing the group is Admin's: the card links there for whoever administers it, and changes nothing itself. */}
      {card.administers && <a className="pc-action" href={groupAdminHref(card.id)}><ShieldCheck size={20}/>{t("workspace.people.manageInAdmin")}</a>}
    </div>}
  </div>;
}
