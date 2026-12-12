import assert from "node:assert/strict";
import { test } from "node:test";
import { toWebAnnotationTarget, type PinnedAnchor, type WebAnnotationSpecificResource } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isPassageAnchor, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import {
  MAIL_HTML_MIME_PART,
  MAIL_PLAIN_MIME_PART,
  type Mailbox,
  type MailMessage,
} from "@open-workspace/mail-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { productPassages } from "@open-workspace/server-core/knowledge-query";
import { mailMessageRevision, resolveMailPartAnchor, type MailAnchorReader } from "./anchors.ts";
import { mailKnowledge } from "./knowledge.ts";
import { memoryMail } from "./memory.ts";

const context: ExecutionContext = {
  workspace: "default",
  actor: { kind: "person", id: "ada", name: "Ada" },
  channel: "http",
  requestId: "req-1",
  scopes: ["read", "write"],
};

function sampleMessage(overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m-1",
    threadId: "t-1",
    from: "alice@openworkspace.test",
    to: ["bob@openworkspace.test"],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: "Quarterly renewal terms",
    preview: "Introductory note",
    text: "Introductory paragraph with plenty of context before the key clause.\n\nWe approve the 85% renewal discount for this order only, with prepayment.\n\nClosing remarks and next steps for contract signature.",
    receivedAt: 1_765_000_000_000,
    unread: false,
    hasAttachment: false,
    attachments: [],
    inReplyTo: [],
    references: [],
    draft: false,
    folders: ["inbox"],
    ...overrides,
  };
}

test("productPassages preserves default source anchor and accepts static or per-field explicit PassageAnchor", () => {
  const defaultHits = productPassages({
    context,
    type: "sites.site",
    id: "s1",
    revision: "r1",
    href: "#/sites/view/s1",
    places: [{ type: "sites.site", id: "s1" }],
    people: [],
    fields: [["body", "Hello workspace."]],
  });
  assert.equal(defaultHits.length, 1);
  assert.deepEqual(defaultHits[0].anchor, { kind: "source", href: "#/sites/view/s1" });

  const staticHits = productPassages({
    context,
    type: "todos.item",
    id: "t1",
    revision: "r1",
    anchor: { kind: "task", listId: "inbox", taskId: "t1" },
    places: [{ type: "todos.list", id: "inbox" }],
    people: [],
    fields: [["title", "Ship release"]],
  });
  assert.deepEqual(staticHits[0].anchor, { kind: "task", listId: "inbox", taskId: "t1" });

  const perFieldHits = productPassages({
    context,
    type: "mail.message",
    id: JSON.stringify(["alice@openworkspace.test", "m-1"]),
    revision: "r1",
    href: "#/mail/alice%40openworkspace.test/all/m-1",
    places: [{ type: "mail.mailbox", id: "alice@openworkspace.test" }],
    people: [],
    fields: [
      ["subject", "Quarterly renewal"],
      ["part:text/plain:0", "Paragraph one", ({ start, text }) => ({
        kind: "mailPart",
        mailboxId: "alice@openworkspace.test",
        messageId: "m-1",
        mimePart: MAIL_PLAIN_MIME_PART,
        startOffset: start,
        quote: { exact: text },
      })],
    ],
  });
  assert.equal(perFieldHits[0].anchor.kind, "source");
  assert.deepEqual(perFieldHits[1].anchor, {
    kind: "mailPart",
    mailboxId: "alice@openworkspace.test",
    messageId: "m-1",
    mimePart: MAIL_PLAIN_MIME_PART,
    startOffset: 0,
    quote: { exact: "Paragraph one" },
  });
});

test("live Mail keeps excluded mailbox queries and citation reads away from their provider", async () => {
  const mailbox = "alice@openworkspace.test";
  const repository = memoryMail();
  await repository.putBinding({ workspace: context.workspace, user: "ada", address: mailbox, provider: "native", state: "active", createdAt: 0 });
  const calls: string[] = [];
  const registry = {
    async execute(id: string) {
      calls.push(id);
      return { mailboxes: [{ address: mailbox, rights: { read: true } }] };
    },
  } as unknown as CapabilityRegistry;
  const source = mailKnowledge(registry, repository);
  const place = { workspace: context.workspace, type: "mail.mailbox", id: mailbox };
  assert.deepEqual(await source.indexingPlace?.ancestors(place), []);
  assert.equal(await source.indexingPlace?.ancestors({ ...place, workspace: "other" }), undefined);
  assert.equal(source.route?.({ query: "renewal", module: "mail" }), "native");
  assert.equal(source.route?.({ query: "renewal" }), "both");
  const excluded = async (module: string, target?: unknown) => {
    assert.equal(module, "mail");
    assert.deepEqual(target, place);
    return false;
  };
  assert.deepEqual(await source.search(context, { query: "renewal" }, excluded), { hits: [] });
  const resource = { workspace: context.workspace, type: "mail.message", id: JSON.stringify([mailbox, "m-1"]) };
  assert.equal(await source.get(context, resource, "subject", excluded), undefined);
  assert.deepEqual(calls, ["mail.mailbox.list"]);
});

test("mailKnowledge produces mailPart anchors for plain and HTML paragraphs while keeping headers searchable", async () => {
  const mailbox = "alice@openworkspace.test";
  const plainMsg = sampleMessage({ id: "m-plain" });
  const htmlMsg = sampleMessage({
    id: "m-html",
    subject: "HTML proposal",
    text: "Summary line.\n\nHTML clause: deliver by December 15.",
    html: "<p>Summary line.</p><p>HTML clause: deliver by December 15.</p><p>Final HTML footer.</p>",
  });
  const trashedMsg = sampleMessage({ id: "m-trash", folders: ["trash"] });
  const messages = new Map([
    [plainMsg.id, plainMsg],
    [htmlMsg.id, htmlMsg],
    [trashedMsg.id, trashedMsg],
  ]);

  const registry = {
    async execute(id: string, input: Record<string, unknown>) {
      if (id === "mail.mailbox.list") {
        const box: Mailbox = {
          address: mailbox,
          name: "Alice",
          provider: "native",
          kind: "personal",
          rights: { read: true, sendAs: true, manage: false },
        };
        return { mailboxes: [box] };
      }
      if (id === "mail.message.search") {
        const list = [plainMsg, htmlMsg];
        return { messages: list, total: list.length, position: 0 };
      }
      if (id === "mail.thread.get") {
        const found = messages.get(String(input.message));
        if (!found) throw new WorkspaceError("not_found", "Missing message");
        return { mailbox, id: found.threadId, subject: found.subject, messages: [found] };
      }
      throw new Error(`Unexpected capability: ${id}`);
    },
  } as unknown as CapabilityRegistry;

  const source = mailKnowledge(registry, memoryMail());
  const plainResult = await source.search(context, { query: "prepayment", ranking: "keyword" });
  assert.equal(plainResult.hits.length, 1);
  const plainHit = plainResult.hits[0];
  assert.equal(plainHit.anchor.kind, "mailPart");
  assert.equal(isPassageAnchor(plainHit.anchor), true);
  assert.equal(plainHit.anchor.mailboxId, mailbox);
  assert.equal(plainHit.anchor.messageId, "m-plain");
  assert.equal(plainHit.anchor.mimePart, MAIL_PLAIN_MIME_PART);
  assert.equal(plainHit.anchor.startOffset, plainMsg.text.indexOf("We approve"));
  assert.equal(plainHit.anchor.quote?.exact, "We approve the 85% renewal discount for this order only, with prepayment.");
  assert.ok(plainHit.anchor.quote?.prefix && [...plainHit.anchor.quote.prefix].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.ok(plainHit.anchor.quote?.suffix && [...plainHit.anchor.quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);

  // Re-reading via get() reconstructs the exact same mailPart passage.
  const fetched = await source.get(context, plainHit.resource, plainHit.key);
  assert.deepEqual(fetched, plainHit);

  // Full-message header search (subject) stays intact.
  const bySubject = await source.search(context, { query: "Quarterly renewal", ranking: "keyword" });
  assert.ok(bySubject.hits.some((hit) => hit.anchor.kind === "source" && hit.text === "Quarterly renewal terms"));

  // HTML email produces text/html mailPart anchors cleanly.
  const htmlResult = await source.search(context, { query: "December 15", ranking: "keyword" });
  assert.equal(htmlResult.hits.length, 1);
  const htmlHit = htmlResult.hits[0];
  assert.equal(htmlHit.anchor.kind, "mailPart");
  assert.equal(htmlHit.anchor.mimePart, MAIL_HTML_MIME_PART);
  assert.equal(htmlHit.anchor.quote?.exact, "HTML clause: deliver by December 15.");

  // W3C Web Annotation target mapping works cleanly on produced mailPart anchor.
  const target = toWebAnnotationTarget(`urn:ow:mail:${mailbox}/${plainMsg.id}`, plainHit.anchor, plainHit.revision) as WebAnnotationSpecificResource;
  assert.equal(target.type, "SpecificResource");
  assert.ok(Array.isArray(target.selector));
  assert.equal(target.selector[0].type, "TextPositionSelector");
  assert.equal(target.selector[1].type, "FragmentSelector");
  assert.equal(target.selector[2].type, "TextQuoteSelector");

  // Trashed messages never yield passages.
  const trashed = await source.get(context, { workspace: "default", type: "mail.message", id: JSON.stringify([mailbox, "m-trash"]) }, plainHit.key);
  assert.equal(trashed, undefined);
});

test("resolveMailPartAnchor enforces rights-first ACLs and handles exact, moved, deleted, and not_found", async () => {
  const mailbox = "alice@openworkspace.test";
  const msg = sampleMessage();
  const rev = mailMessageRevision(msg);
  const para2 = "We approve the 85% renewal discount for this order only, with prepayment.";
  const offset2 = msg.text.indexOf(para2);
  let threadCalls = 0;

  const reader = (allowed: boolean, current?: MailMessage): MailAnchorReader => ({
    async use() {
      if (!allowed) throw new WorkspaceError("forbidden", "You may not use this mailbox.");
      return {};
    },
    async thread() {
      threadCalls++;
      if (!current) throw new WorkspaceError("not_found", "Missing message.");
      return { mailbox, messages: [current] };
    },
  });

  const mailAnchor = {
    kind: "mailPart" as const,
    mailboxId: mailbox,
    messageId: msg.id,
    mimePart: MAIL_PLAIN_MIME_PART,
    startOffset: offset2,
    quote: { exact: para2, prefix: msg.text.slice(offset2 - 20, offset2), suffix: msg.text.slice(offset2 + para2.length, offset2 + para2.length + 20) },
  };
  const pinned: PinnedAnchor = {
    resource: { workspace: "default", type: "mail.message", id: JSON.stringify([mailbox, msg.id]) },
    revision: rev,
    anchor: mailAnchor,
  };

  // 1. Rights-first denial never invokes thread().
  const denied = await resolveMailPartAnchor(context, reader(false, msg), pinned);
  assert.equal(denied.status, "unavailable");
  assert.equal(denied.reason, "unreadable");
  assert.equal(denied.unavailableReason, "unreadable");
  assert.equal(threadCalls, 0);

  // 2. Exact match for authorized reader.
  const exact = await resolveMailPartAnchor(context, reader(true, msg), pinned);
  assert.equal(exact.status, "exact");
  assert.equal(exact.matchedText, para2);
  assert.equal(exact.currentRevision, rev);
  assert.equal(exact.resolvedAnchor?.kind, "mailPart");
  assert.equal(exact.resolvedAnchor.startOffset, offset2);

  // 3. Moved re-anchoring when startOffset shifted.
  const shifted: PinnedAnchor = {
    ...pinned,
    anchor: { ...mailAnchor, startOffset: 0 },
  };
  const moved = await resolveMailPartAnchor(context, reader(true, msg), shifted);
  assert.equal(moved.status, "moved");
  assert.equal(moved.resolvedAnchor?.kind, "mailPart");
  assert.equal(moved.resolvedAnchor.startOffset, offset2);
  assert.equal(moved.matchedText, para2);

  // 4. Deleted / trashed message returns unavailable/deleted.
  const deleted = await resolveMailPartAnchor(context, reader(true, undefined), pinned);
  assert.equal(deleted.status, "unavailable");
  assert.equal(deleted.reason, "deleted");

  const trashed = await resolveMailPartAnchor(context, reader(true, { ...msg, folders: ["trash"] }), pinned);
  assert.equal(trashed.status, "unavailable");
  assert.equal(trashed.reason, "deleted");

  // 5. Missing quote in changed message returns version_not_retained when pinned to a revision.
  const changed = await resolveMailPartAnchor(context, reader(true, { ...msg, text: "Completely rewritten body." }), pinned);
  assert.equal(changed.status, "unavailable");
  assert.equal(changed.reason, "version_not_retained");

  // 6. Strict mailboxId verification fails closed to unreadable on mismatched resource, thread mailbox, or message accountId.
  const mismatchedResource: PinnedAnchor = {
    ...pinned,
    resource: { workspace: "default", type: "mail.message", id: JSON.stringify(["other@openworkspace.test", msg.id]) },
  };
  const resMismatch = await resolveMailPartAnchor(context, reader(true, msg), mismatchedResource);
  assert.equal(resMismatch.status, "unavailable");
  assert.equal(resMismatch.reason, "unreadable");

  const wrongThreadBoxReader: MailAnchorReader = {
    async use() { return { mailbox: { address: mailbox } }; },
    async thread() { return { mailbox: "other@openworkspace.test", messages: [msg] }; },
  };
  const threadBoxMismatch = await resolveMailPartAnchor(context, wrongThreadBoxReader, pinned);
  assert.equal(threadBoxMismatch.status, "unavailable");
  assert.equal(threadBoxMismatch.reason, "unreadable");

  const wrongAccountIdMsg = Object.assign({}, msg, { accountId: "other@openworkspace.test" });
  const accountMismatch = await resolveMailPartAnchor(context, reader(true, wrongAccountIdMsg), pinned);
  assert.equal(accountMismatch.status, "unavailable");
  assert.equal(accountMismatch.reason, "unreadable");

  // 7. Cross-MIME-part fallback accurately reports matched.mimePart (never stale anchor.mimePart).
  const htmlOnlyQuote = "Approved exclusively inside the HTML MIME part.";
  const multiPartMsg = sampleMessage({
    text: "Plain fallback summary without the clause.",
    html: `<p>Intro.</p><p>${htmlOnlyQuote}</p>`,
  });
  const plainToHtmlPinned: PinnedAnchor = {
    resource: pinned.resource,
    anchor: {
      kind: "mailPart",
      mailboxId: mailbox,
      messageId: msg.id,
      mimePart: MAIL_PLAIN_MIME_PART,
      startOffset: 0,
      quote: { exact: htmlOnlyQuote },
    },
  };
  const movedToHtml = await resolveMailPartAnchor(context, reader(true, multiPartMsg), plainToHtmlPinned);
  assert.equal(movedToHtml.status, "moved");
  assert.equal(movedToHtml.resolvedAnchor?.kind, "mailPart");
  assert.equal(movedToHtml.resolvedAnchor.mimePart, MAIL_HTML_MIME_PART);
  assert.equal(movedToHtml.matchedText, htmlOnlyQuote);
});
