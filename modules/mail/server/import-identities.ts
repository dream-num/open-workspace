export type { PrivateImportGrant } from "@open-workspace/core/mail-import";
import { astring, imapSession, SignInRefused, type ImapSecret, type ImapServer } from "./providers/imap-client.ts";

export class ImportSourceError extends Error {
  readonly reason: "reconnect" | "source_unavailable" | "ambiguous";
  constructor(reason: ImportSourceError["reason"]) {
    super("The IMAP source could not be used.");
    this.reason = reason;
  }
}

/** Stable message identities distinguish one message in different folders from independent deliveries of identical bytes. */
export async function withImportIdentities<T>(server: ImapServer, user: string, secret: ImapSecret,
  use: (read: (folder: string, uidValidity: number, uids: number[]) => Promise<Map<number, string>>, count: (folder: string) => Promise<number>) => Promise<T>): Promise<T> {
  const session = await imapSession(server, user, secret).catch(error => {
    throw new ImportSourceError(error instanceof SignInRefused ? "reconnect" : "source_unavailable");
  });
  try {
    const capabilities = await session.capabilities();
    const item = capabilities.includes("OBJECTID+") ? "OBJECTID" : capabilities.includes("OBJECTID") ? "EMAILID"
      : capabilities.includes("X-GM-EXT-1") ? "X-GM-MSGID" : undefined;
    return await use(async (folder, uidValidity, uids) => {
      if (!item) throw new ImportSourceError("ambiguous");
      const opened = await session.run("EXAMINE ", astring(folder));
      const validity = opened.map((response) => /\[UIDVALIDITY (\d+)\]/i.exec(response.line)?.[1]).find(Boolean);
      if (Number(validity) !== uidValidity) throw new ImportSourceError("ambiguous");
      const ids = new Map<number, string>();
      for (const row of await session.fetch(uids, `UID ${item}`)) {
        const value = row.get(item);
        let id = value;
        if (Array.isArray(value)) {
          const index = item === "OBJECTID" ? value.indexOf("EMAILID") + 1 : 0;
          id = item === "OBJECTID" && !index ? undefined : value[index];
        }
        if (typeof id === "string" && id) ids.set(Number(row.get("UID")), id);
      }
      if (uids.some((uid) => !ids.has(uid))) throw new ImportSourceError("ambiguous");
      return ids;
    }, async (folder) => {
      for (const response of await session.run("STATUS ", astring(folder), " (MESSAGES)")) {
        const count = /\bMESSAGES (\d+)\b/i.exec(response.line);
        if (count) return Number(count[1]);
      }
      throw new Error("The source folder did not report a message count.");
    });
  } finally {
    await session.logout();
  }
}
