import { kindById } from "@open-workspace/client-core/apps";
import { File } from "@open-workspace/client-core/ui/icons";
import type { FileAccessCheck, FileRecipientWithout } from "@open-workspace/core/file-sending";
import type { MailCardCheck } from "@open-workspace/mail-contracts";

/*
 * A Drive file's icon on its card in a message and in the composer (E4; MAIL-050, MAIL-051): the one its app declares
 * for its kind, and the plain file for a kind no app opens, such as an uploaded file.
 */
export const kindIcon = (kind: string | undefined) => (kind ? kindById(kind)?.icon : undefined) ?? File;

/**
 * What Mail found of who may open each card (MAIL-050), as the workspace's dialog of who cannot open a file reads it
 * (OD3): a person of the organization who may not can be given access through Drive; an address the workspace cannot
 * tell, or one outside the organization, cannot be from here, and outside ones are people from outside.
 */
export function cardAccessOf(checks: readonly MailCardCheck[]): FileAccessCheck {
  let external = false;
  const files = checks.map((check) => ({
    file: { id: check.file, name: check.name },
    canShare: check.share,
    ...(check.grantable ? { grantable: check.grantable } : {}),
    cannotOpen: check.recipients.flatMap((recipient): FileRecipientWithout[] => {
      if (recipient.access === "open") return [];
      if (recipient.access === "outside") external = true;
      return recipient.access === "no_access" && recipient.user
        ? [{ kind: "user", id: recipient.user, name: recipient.address, shareable: true }]
        : [{ kind: "address", id: recipient.address, name: recipient.address, shareable: false }];
    }),
  }));
  return { files, ...(external ? { external: true } : {}) };
}
