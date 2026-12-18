import { kindById } from "@open-workspace/client-core/apps";
import { uploadIcon } from "@open-workspace/client-core/uploads";
import type { FileAccessCheck, FileRecipientWithout } from "@open-workspace/core/file-sending";
import type { MailCardCheck } from "@open-workspace/mail-contracts";

/** Native files use their app icon. Uploads use the same format marks as Drive and mail attachments. */
export const cardIcon = (kind: string | undefined, name: string, mediaType?: string) =>
  (kind && kind !== "upload" ? kindById(kind)?.icon : undefined) ?? uploadIcon({ name, mediaType });

/**
 * What Mail found of who may open each card (MAIL-050), as the workspace's dialog of who cannot open a file reads it
 * (OD3): offer sharing only for resolved users where the file permits it. An unresolved address gets a warning.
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
        ? [{ kind: "user", id: recipient.user, name: recipient.address, shareable: recipient.shareable ?? check.share }]
        : [{ kind: "address", id: recipient.address, name: recipient.address, shareable: false, unknown: true }];
    }),
  }));
  return { files, ...(external ? { external: true } : {}) };
}
