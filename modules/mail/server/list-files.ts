import { cardLinksOf, mailCardLink, type MailAttachment } from "@open-workspace/mail-contracts";

/** A list can find Drive cards beyond a provider's truncated snippet without fetching mail bodies. */
export const fileLinksHeader = "X-Open-Workspace-File-Links";

export function fileLinkHeader(text: string, origin?: string): Record<string, string> {
  if (!origin) return {};
  const links = cardLinksOf(text, origin).slice(0, 10).map(({ file }) => mailCardLink(origin, file));
  return links.length ? { [fileLinksHeader]: links.join(" ") } : {};
}

export function listedAttachments(files: MailAttachment[]) {
  return files.filter(file => !(file.inline && file.cid));
}
