/*
 * What the dialog of who cannot open a file offers (OD3, decision 0093, point 5), apart from how it is drawn, so that
 * the rules are tested without a browser: never to share what the sender may not, and never a role above their own.
 */
import { SENDING_ROLES, type FileAccessCheck, type FileAccessEntry, type SendingRole } from "@open-workspace/core/file-sending";

/** Whether a check found anyone who cannot open a file, or people from outside, which is what the dialog is for. */
export const needsAccessDialog = (check: FileAccessCheck) => Boolean(check.external || check.files.some((entry) => entry.cannotOpen.length));

/** Those who cannot open a file, and those for whom it cannot be told. */
export const lackingOf = (entry: FileAccessEntry) => ({ cannot: entry.cannotOpen.filter((each) => !each.unknown), unknown: entry.cannotOpen.filter((each) => each.unknown) });

/** What the dialog asks: to share, or, where there is nothing to share, whether to go on knowing who cannot or may not open the files. */
export function accessTitle(check: FileAccessCheck | undefined): "external" | "share" | "cannot" | "unknown" {
  if (check?.external) return "external";
  const { lacking, roles } = accessChoices(check);
  if (!check || roles.length) return "share";
  return lacking.some((entry) => lackingOf(entry).cannot.length) ? "cannot" : "unknown";
}

export interface AccessChoices {
  /** The files someone cannot open. */
  lacking: FileAccessEntry[];
  /** Of those, the ones the sender may share with someone who cannot open them. */
  shareable: FileAccessEntry[];
  /** The roles the sender may give on every one of those, the least first; none where there is nothing to share. */
  roles: SendingRole[];
}

export function accessChoices(check: FileAccessCheck | undefined): AccessChoices {
  const lacking = check?.files.filter((entry) => entry.cannotOpen.length) ?? [];
  const shareable = lacking.filter((entry) => entry.canShare && entry.cannotOpen.some((recipient) => recipient.shareable !== false));
  const roles = shareable.length ? SENDING_ROLES.filter((each) => shareable.every((entry) => !entry.grantable || entry.grantable.includes(each))) : [];
  return { lacking, shareable: roles.length ? shareable : [], roles };
}

/** The grants sharing makes through Drive: each person or group on each file they cannot open and may be given from here. */
export function grantsOf(check: FileAccessCheck): { file: string; subject: { kind: "user" | "group"; id: string } }[] {
  return accessChoices(check).shareable.flatMap((entry) => entry.cannotOpen.flatMap((recipient) =>
    recipient.shareable !== false && (recipient.kind === "user" || recipient.kind === "group") ? [{ file: entry.file.id, subject: { kind: recipient.kind, id: recipient.id } }] : []));
}
