import type { SharedMail } from "@open-workspace/client-core/apps";
import { translate } from "@open-workspace/client-core/i18n";
import { mailApi } from "./api";

let pending: (SharedMail & { address: string; key: string }) | undefined;

export async function composeShared(mail: SharedMail) {
  const mailbox = (await mailApi.mailboxes()).find(box => box.rights.sendAs);
  if (!mailbox) throw new Error(translate("workspace.send.noMailbox"));
  const key = crypto.randomUUID();
  pending = { ...mail, key, address: mailbox.address };
  location.hash = `#/mail/${encodeURIComponent(mailbox.address)}/inbox?shared=${key}`;
}

export function takeSharedMail(key: string, user: string, workspace: string, address: string) {
  const item = pending;
  if (item?.key !== key) return;
  pending = undefined;
  if (item.user !== user || item.workspace !== workspace || item.address !== address) return;
  const file = item.file;
  return {
    subject: item.subject,
    text: item.text,
    cards: file ? [{ file: file.id, name: file.name, kind: file.kind }] : [],
  };
}
