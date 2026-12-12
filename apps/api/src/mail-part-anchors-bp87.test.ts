import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
  toWebAnnotationTarget,
  type AnchorResolutionResult,
  type WebAnnotationSpecificResource,
} from "@open-workspace/core/anchors";
import {
  isPassageAnchor,
  QUOTE_CONTEXT_MAX_CHARS,
  type KnowledgePassage,
  type KnowledgeSearchPage,
} from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

const MAIL_PLAIN_MIME_PART = "text/plain";
const MAIL_HTML_MIME_PART = "text/html";

/*
 * BP87 Dual-DB Acceptance Test (Z.17 E.8, E.9, E.10, P.7 #5 / DEC-AT-105):
 * Verifies on both SQLite and PostgreSQL over HTTP and MCP that:
 * 1. Multi-paragraph plain-text and HTML emails produce `mailPart` anchors via `knowledge.search`
 *    with exact `mailboxId`, `messageId`, `mimePart`, `startOffset`, and bounded <=32-code-point quotes;
 * 2. Full-message header search (subject/sender) remains intact;
 * 3. `toWebAnnotationTarget` projects produced `mailPart` anchors to W3C Web Annotation selectors;
 * 4. `mail.anchor.resolve` resolves exact, moved (quote re-anchored), deleted/trashed, and unreadable anchors
 *    under live caller rights without leaking existence or content to unauthorized callers.
 */

const SECRET = "bp87-mail-anchor-secret";

async function seedHtmlEmail(
  endpoint: string,
  mailbox: string,
  message: { from: string; subject: string; text: string; html: string },
) {
  const headers = { authorization: `Bearer ${SECRET}`, "x-workspace-id": "default", "content-type": "application/json" };
  const listRes = await fetch(`${endpoint}/internal/v1/mailboxes?workspaceId=default&address=${encodeURIComponent(mailbox)}`, { headers });
  assert.equal(listRes.status, 200);
  const { mailboxes } = (await listRes.json()) as { mailboxes: { id: string }[] };
  const mailboxId = mailboxes[0].id;
  const crlf = "\r\n";
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const alt = "bp87-alt";
  const raw = [
    `From: ${message.from}`,
    `To: ${mailbox}`,
    `Subject: ${message.subject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(message.text),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(message.html),
    `--${alt}--`,
    "",
  ].join(crlf);
  const response = await fetch(`${endpoint}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/import`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      folderRole: "inbox",
      rawBytesBase64: Buffer.from(raw, "utf8").toString("base64"),
      flags: [],
    }),
  });
  assert.equal(response.status, 201);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP87 mailPart anchors produced, Web Annotation mapped, resolved, and ACL-enforced over HTTP & MCP`, async (t) => {
    const mail = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))], {
      env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(async () => {
      const closed = once(mail, "exit");
      mail.kill();
      await closed;
    });
    const [line] = await once(createInterface({ input: mail.stdout! }), "line") as [string];
    const endpoint = /http:\/\/\S+/.exec(line)![0];

    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const api = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,localization,mail,knowledge",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
    }).finally(() => {
      if (pg) t.after(() => pg.stop());
    });

    const admin = await api.person("manager", "owner", "default", 180_000);
    const ada = await api.person("ada", "member", "default", 180_000);
    const bob = await api.person("bob", "member", "default", 180_000);

    const ok = async <T,>(id: string, args: object, who: Headers = ada): Promise<T> => {
      const out = await api.capability(id, args, who);
      assert.equal(out.status, 200, `${id} failed: ${JSON.stringify(out.body)}`);
      return out.body as T;
    };

    const aliceBox = "alice@openworkspace.test";
    const bobBox = "bob@openworkspace.test";
    for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", endpoint], ["mail.native.secret", SECRET]] as const) {
      await ok("admin.setting.change", { key, value, expectedVersion: 0 }, admin);
    }
    await ok("mail.admin.binding.set", { user: "ada", address: aliceBox, bound: true }, admin);
    await ok("mail.admin.binding.set", { user: "bob", address: bobBox, bound: true }, admin);

    // 1. Multi-paragraph plain-text mail with prefix/suffix longer than 32 code points.
    const para1 = "Opening background paragraph with extensive review notes and emoji 📋✅ exceeding thirty-two characters.";
    const para2 = "CobaltRenewalClause: we approve the 85% discount for this order only, with a full year paid in advance.";
    const para3 = "Closing logistics paragraph with Chinese 合同签署确认 and additional follow-up steps past thirty-two chars.";
    const body = `${para1}\n\n${para2}\n\n${para3}`;
    await ok("mail.message.send", {
      mailbox: aliceBox,
      to: [aliceBox],
      subject: "CobaltRenewalSubject Q4 approval",
      text: body,
    });

    // Search paragraph #2 via HTTP knowledge.search (self-send produces Sent + Inbox copies in Alice's mailbox).
    const found = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "CobaltRenewalClause",
      module: "mail",
      ranking: "keyword",
    });
    assert.ok(found.passages.length >= 1, "expected at least one mailPart passage");
    assert.ok(found.passages.every((p) => p.anchor.kind === "mailPart"));
    const hit: KnowledgePassage = found.passages[0];
    assert.equal(hit.resource.type, "mail.message");
    assert.equal(hit.anchor.kind, "mailPart");
    assert.equal(isPassageAnchor(hit.anchor), true);
    assert.equal(hit.anchor.mailboxId, aliceBox);
    assert.equal(hit.anchor.mimePart, MAIL_PLAIN_MIME_PART);
    assert.equal(hit.anchor.startOffset, body.indexOf(para2));
    assert.equal(hit.text, para2);
    assert.equal(hit.anchor.quote?.exact, para2);
    assert.ok(hit.anchor.quote?.prefix, "expected prefix on paragraph #2");
    assert.ok(hit.anchor.quote?.suffix, "expected suffix on paragraph #2");
    assert.ok([...hit.anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
    assert.ok([...hit.anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);
    assert.equal(body.slice(hit.anchor.startOffset, hit.anchor.startOffset + hit.anchor.quote.exact.length), para2);

    // knowledge.passage.get reconstructs the exact same passage.
    const fetched = await ok<KnowledgePassage>("knowledge.passage.get", { id: hit.id });
    assert.deepEqual(fetched, hit);

    // Full-message header search (subject) still works.
    const bySubject = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "CobaltRenewalSubject",
      module: "mail",
      ranking: "keyword",
    });
    assert.ok(bySubject.passages.some((p) => p.anchor.kind === "source" && p.text.includes("CobaltRenewalSubject")));

    // 2. HTML multi-paragraph email produces `text/html` mailPart anchors.
    const htmlPara2 = "SaffronHtmlClause: deliver the final invoice before December 20.";
    await seedHtmlEmail(endpoint, aliceBox, {
      from: "partner@vendor.test",
      subject: "Saffron HTML contract",
      text: `HTML summary intro.\n\n${htmlPara2}\n\nHTML closing footer.`,
      html: `<p>HTML summary intro.</p><p>${htmlPara2}</p><p>HTML closing footer.</p>`,
    });
    const htmlSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "SaffronHtmlClause",
      module: "mail",
      ranking: "keyword",
    });
    assert.equal(htmlSearch.passages.length, 1);
    const htmlHit = htmlSearch.passages[0];
    assert.equal(htmlHit.anchor.kind, "mailPart");
    assert.equal(htmlHit.anchor.mailboxId, aliceBox);
    assert.equal(htmlHit.anchor.mimePart, MAIL_HTML_MIME_PART);
    assert.equal(htmlHit.anchor.quote?.exact, htmlPara2);

    // 3. W3C Web Annotation target mapping (E.10) on the produced `mailPart` anchor.
    const resourceUri = `urn:open-workspace:mail:${encodeURIComponent(hit.anchor.mailboxId)}/${encodeURIComponent(hit.anchor.messageId)}`;
    const target = toWebAnnotationTarget(resourceUri, hit.anchor, hit.revision) as WebAnnotationSpecificResource;
    assert.equal(target.type, "SpecificResource");
    assert.equal(target.source, resourceUri);
    assert.equal(target.revision, hit.revision);
    assert.deepEqual(target.state, { type: "TimeState", revision: hit.revision });
    assert.ok(Array.isArray(target.selector));
    assert.deepEqual(target.selector[0], {
      type: "TextPositionSelector",
      start: hit.anchor.startOffset,
      end: hit.anchor.startOffset + para2.length,
    });
    assert.deepEqual(target.selector[1], {
      type: "FragmentSelector",
      value: `mailPart=${encodeURIComponent(hit.anchor.mailboxId)}/${encodeURIComponent(hit.anchor.messageId)}/${encodeURIComponent(hit.anchor.mimePart)}`,
      conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
    });
    assert.deepEqual(target.selector[2], {
      type: "TextQuoteSelector",
      exact: hit.anchor.quote.exact,
      prefix: hit.anchor.quote.prefix,
      suffix: hit.anchor.quote.suffix,
    });

    // 4. `mail.anchor.resolve` over HTTP and MCP: exact and quote-moved re-anchoring.
    const exactHttp = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: hit.anchor.mailboxId,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: hit.anchor.startOffset,
      quote: hit.anchor.quote,
      revision: hit.revision,
    });
    assert.equal(exactHttp.status, "exact");
    assert.equal(exactHttp.matchedText, para2);
    assert.equal(exactHttp.currentRevision, hit.revision);

    const movedHttp = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: hit.anchor.mailboxId,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: 0,
      quote: hit.anchor.quote,
      revision: hit.revision,
    });
    assert.equal(movedHttp.status, "moved");
    assert.equal(movedHttp.resolvedAnchor?.kind, "mailPart");
    assert.equal(movedHttp.resolvedAnchor.startOffset, hit.anchor.startOffset);
    assert.equal(movedHttp.matchedText, para2);

    // MCP channel verification for both knowledge_search and mail_anchor_resolve.
    const program = await api.app("Mail anchor MCP client", ada, "read");
    const mcpSearch = await api.mcp("tools/call", {
      name: "knowledge_search",
      arguments: { query: "CobaltRenewalClause", module: "mail", ranking: "keyword" },
    }, program.headers);
    assert.ok(!mcpSearch.body.result?.isError, JSON.stringify(mcpSearch.body));
    const mcpPage = JSON.parse(mcpSearch.body.result.content[0].text) as KnowledgeSearchPage;
    assert.ok(mcpPage.passages.length >= 1);
    assert.ok(mcpPage.passages.every((p) => p.anchor.kind === "mailPart"));

    const mcpResolve = await api.mcp("tools/call", {
      name: "mail_anchor_resolve",
      arguments: {
        mailbox: hit.anchor.mailboxId,
        message: hit.anchor.messageId,
        mimePart: hit.anchor.mimePart,
        startOffset: hit.anchor.startOffset,
        quote: hit.anchor.quote,
        revision: hit.revision,
      },
    }, program.headers);
    assert.ok(!mcpResolve.body.result?.isError, JSON.stringify(mcpResolve.body));
    const mcpResolved = JSON.parse(mcpResolve.body.result.content[0].text) as AnchorResolutionResult;
    assert.equal(mcpResolved.status, "exact");
    assert.equal(mcpResolved.matchedText, para2);

    // 5. Unauthorized user (Bob) cannot search, read passage, or resolve Alice's mailPart anchor.
    const bobSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "CobaltRenewalClause",
      module: "mail",
      ranking: "keyword",
    }, bob);
    assert.deepEqual(bobSearch.passages, []);

    const bobPassage = await api.capability("knowledge.passage.get", { id: hit.id }, bob);
    assert.equal(bobPassage.status, 404);

    const bobResolve = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: hit.anchor.mailboxId,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: hit.anchor.startOffset,
      quote: hit.anchor.quote,
      revision: hit.revision,
    }, bob);
    assert.equal(bobResolve.status, "unavailable");
    assert.equal(bobResolve.reason, "unreadable");
    assert.equal(bobResolve.unavailableReason, "unreadable");
    assert.equal(bobResolve.matchedText, undefined);
    assert.equal(bobResolve.resolvedAnchor, undefined);
    assert.equal(bobResolve.currentRevision, undefined);

    // Non-existent message in Alice's mailbox returns identical `unreadable` to Bob (no existence side-channel).
    const bobOracle = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: aliceBox,
      message: "does-not-exist-999",
      mimePart: MAIL_PLAIN_MIME_PART,
      startOffset: 0,
    }, bob);
    assert.equal(bobOracle.status, "unavailable");
    assert.equal(bobOracle.reason, "unreadable");

    // Strict mailboxId verification: mismatched pinned resource mailbox fails closed to `unreadable` even for authorized callers.
    const mailboxMismatch = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: bobBox,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: hit.anchor.startOffset,
      quote: hit.anchor.quote,
      resource: { workspace: "default", type: "mail.message", id: JSON.stringify([aliceBox, hit.anchor.messageId]) },
    }, bob);
    assert.equal(mailboxMismatch.status, "unavailable");
    assert.equal(mailboxMismatch.reason, "unreadable");
    assert.equal(mailboxMismatch.unavailableReason, "unreadable");

    // Cross-MIME-part fallback accurately reports `text/html` when quote matches only in the HTML MIME part.
    const htmlOnlyFallbackClause = "VermilionHtmlOnlyClause: signed addendum lives only in the HTML body.";
    await seedHtmlEmail(endpoint, aliceBox, {
      from: "counsel@vendor.test",
      subject: "Vermilion MIME fallback",
      text: "Plain text notice without the addendum.",
      html: `<p>Header note.</p><p>${htmlOnlyFallbackClause}</p>`,
    });
    const fallbackListed = await ok<{ messages: { id: string }[] }>("mail.message.search", {
      mailbox: aliceBox,
      subject: "Vermilion MIME fallback",
    }, ada);
    assert.equal(fallbackListed.messages.length, 1);
    const fallbackMessageId = fallbackListed.messages[0].id;
    const crossPartMoved = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: aliceBox,
      message: fallbackMessageId,
      mimePart: MAIL_PLAIN_MIME_PART,
      startOffset: 0,
      quote: { exact: htmlOnlyFallbackClause },
    }, ada);
    assert.equal(crossPartMoved.status, "moved");
    assert.equal(crossPartMoved.resolvedAnchor?.kind, "mailPart");
    assert.equal(crossPartMoved.resolvedAnchor.mimePart, MAIL_HTML_MIME_PART);

    // Whitespace-only mailbox or message identifiers are rejected at input validation.
    const blankMailbox = await api.capability("mail.anchor.resolve", {
      mailbox: "   ",
      message: fallbackMessageId,
      mimePart: MAIL_PLAIN_MIME_PART,
      startOffset: 0,
    }, ada);
    assert.equal(blankMailbox.status, 400);
    const blankMessage = await api.capability("mail.anchor.resolve", {
      mailbox: aliceBox,
      message: "   ",
      mimePart: MAIL_PLAIN_MIME_PART,
      startOffset: 0,
    }, ada);
    assert.equal(blankMessage.status, 400);

    // 6. Revoking Ada's binding blocks both knowledge.passage.get and mail.anchor.resolve immediately.
    await ok("mail.admin.binding.set", { user: "ada", address: aliceBox, bound: false }, admin);
    assert.equal((await api.capability("knowledge.passage.get", { id: hit.id }, ada)).status, 404);
    const revokedResolve = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: hit.anchor.mailboxId,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: hit.anchor.startOffset,
      quote: hit.anchor.quote,
    }, ada);
    assert.equal(revokedResolve.status, "unavailable");
    assert.equal(revokedResolve.reason, "unreadable");

    // 7. Re-bind Ada and move the messages to Trash -> resolves as unavailable/deleted and leaves search.
    await ok("mail.admin.binding.set", { user: "ada", address: aliceBox, bound: true }, admin);
    const allMessageIds = [...new Set(found.passages.map((p) => (p.anchor.kind === "mailPart" ? p.anchor.messageId : "")).filter(Boolean))];
    await ok("mail.message.move", { mailbox: aliceBox, messages: allMessageIds, to: "trash" }, ada);
    const trashedResolve = await ok<AnchorResolutionResult>("mail.anchor.resolve", {
      mailbox: hit.anchor.mailboxId,
      message: hit.anchor.messageId,
      mimePart: hit.anchor.mimePart,
      startOffset: hit.anchor.startOffset,
      quote: hit.anchor.quote,
    }, ada);
    assert.equal(trashedResolve.status, "unavailable");
    assert.equal(trashedResolve.reason, "deleted");
    assert.equal(trashedResolve.unavailableReason, "deleted");

    const afterTrashSearch = await ok<KnowledgeSearchPage>("knowledge.search", {
      query: "CobaltRenewalClause",
      module: "mail",
      ranking: "keyword",
    }, ada);
    assert.deepEqual(afterTrashSearch.passages, []);
  });
}
