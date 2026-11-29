import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { imapSession } from "../providers/imap-client.ts";

/** Seeds disposable legacy accounts using IMAP alone. The migration itself gets the ordinary account login. */
export async function emptyDovecotMailbox(port: number, address: string, password: string) {
  assert.match(address, /^(sqlite|postgres)-old-(ada|grace)@legacy\.example\.test$/);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && password);
  async function use<T>(work: (session: Awaited<ReturnType<typeof imapSession>>) => Promise<T>) {
    const session = await imapSession({ host: "127.0.0.1", port, security: "none" }, address, password);
    try { return await work(session); } finally { await session.logout(); }
  }
  await use(async session => {
    assert.ok((await session.run("ID NIL")).some(response => /"name" "Dovecot"/i.test(response.line)));
    assert.deepEqual((await session.list()).map(folder => folder.name.toUpperCase()), ["INBOX"]);
    await session.run("EXAMINE INBOX");
    assert.deepEqual(await session.search(["ALL"]), []);
    await session.run('CREATE "Migration"');
    await session.run('CREATE "Migration/Archive"');
  });
  async function appendBatch(messages: readonly Buffer[], read: boolean) {
    await use(async session => {
      for (const bytes of messages) {
        await session.run('APPEND "Migration/Archive" ', read ? "(\\Seen \\Answered)" : "(\\Flagged)",
          ' "08-Mar-2021 12:34:56 +0000" ', bytes);
      }
    });
  }
  return {
    address, password, port,
    append: (bytes: Buffer, read: boolean) => appendBatch([bytes], read),
    appendBatch,
    async snapshot() {
      return use(async session => {
        await session.run('EXAMINE "Migration/Archive"');
        const uids = await session.search(["ALL"]);
        const rows = await session.fetch(uids, "UID FLAGS INTERNALDATE BODY.PEEK[]");
        assert.equal(rows.length, uids.length);
        return rows.map(row => {
          const bytes = row.get("BODY[]"), flags = row.get("FLAGS");
          assert.ok(Buffer.isBuffer(bytes) && Array.isArray(flags));
          return { hash: createHash("sha256").update(bytes).digest("hex"), folders: ["Archive"],
            flags: flags.map(flag => String(flag).toLowerCase().replace(/^\\/, "$")).filter(flag => flag !== "$recent").sort(),
            arrival: new Date(String(row.get("INTERNALDATE"))).toISOString().replace(".000Z", "Z") };
        });
      });
    },
  };
}
