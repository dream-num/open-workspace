import type { AddressBookKind, AddressBookSource } from "@open-workspace/core/address-book";
import type { DirectoryMemberState } from "@open-workspace/core/people";
import { Avatar as PersonAvatar } from "../PersonAvatar";
import { Tag, Users } from "../ui/icons";

/** Directory members use the workspace fallback. Departed/erased members render in grayscale (OFF2). */
export function Avatar({ entry, size = 32 }: { entry: { id?: string; name: string; picture?: string; kind: AddressBookKind; source?: AddressBookSource; memberState?: DirectoryMemberState }; size?: number }) {
  const departed = entry.memberState === "departed" || entry.memberState === "erased";
  const erased = entry.memberState === "erased";
  const first = [...(entry.name.trim() || "?")][0].toLocaleUpperCase();
  if (entry.kind === "person" && entry.id && !departed && (!entry.source || entry.source === "directory")) {
    return <PersonAvatar user={entry} size={size} className="pp-avatar person"/>;
  }
  if (!erased && entry.picture) {
    return <img className={`pp-avatar${departed ? " pp-avatar-departed" : ""}`} src={entry.picture} alt="" width={size} height={size} referrerPolicy="no-referrer" data-member-state={entry.memberState}/>;
  }
  return <span className={`pp-avatar ${entry.kind}${departed ? " pp-avatar-departed" : ""}`} style={{ width: size, height: size }} aria-hidden="true" data-member-state={entry.memberState}>
    {entry.kind === "group" ? <Users size={Math.round(size * 0.6)}/>
      : entry.kind === "label" ? <Tag size={Math.round(size * 0.55)}/>
      : erased ? <Users size={Math.round(size * 0.52)}/>
      : first}
  </span>;
}
