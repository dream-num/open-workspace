import assert from "node:assert/strict";
import { test } from "node:test";
import { MAIL_MESSAGE_RESOURCE, MAIL_PLAIN_MIME_PART } from "@open-workspace/mail-contracts";
import { mailApi } from "./api.ts";
import {
  mailPartAnchorHref,
  mailPassageNavigation,
  openMailPartAnchor,
  parseMailPartRoute,
  registerMailPassageNavigation,
  resolveMailPartTarget,
} from "./knowledge-navigation.ts";

test("mailPart navigation builds, parses, and dispatches mail paragraph anchor URLs", () => {
  const anchor = {
    kind: "mailPart" as const,
    mailboxId: "alice@openworkspace.test",
    messageId: "msg-22",
    mimePart: MAIL_PLAIN_MIME_PART,
    startOffset: 84,
    quote: {
      exact: "Second paragraph approved with prepayment.",
      prefix: "First paragraph.\n\n",
      suffix: "\n\nThird paragraph.",
    },
  };

  assert.equal(mailPassageNavigation.kind, "mailPart");
  const href = mailPartAnchorHref(anchor, "rev-7");
  assert.match(href, /^#\/mail\/message\/msg-22\?/);

  const parsedDirect = parseMailPartRoute(href);
  assert.equal(parsedDirect.mailbox, "alice@openworkspace.test");
  assert.equal(parsedDirect.message, "msg-22");
  assert.equal(parsedDirect.revision, "rev-7");
  assert.deepEqual(parsedDirect.anchor, anchor);

  // Also parses mailbox-scoped routes carrying anchor query params.
  const scopedRoute = `/mail/${encodeURIComponent(anchor.mailboxId)}/all/${encodeURIComponent(anchor.messageId)}?part=text%2Fplain&offset=84&quote=${encodeURIComponent(anchor.quote.exact)}`;
  const parsedScoped = parseMailPartRoute(scopedRoute);
  assert.equal(parsedScoped.mailbox, anchor.mailboxId);
  assert.equal(parsedScoped.message, anchor.messageId);
  assert.equal(parsedScoped.anchor?.startOffset, 84);
  assert.equal(parsedScoped.anchor?.quote?.exact, anchor.quote.exact);

  // openMailPartAnchor invokes registered listeners and returns the canonical href.
  const seen: string[] = [];
  const stop = registerMailPassageNavigation((_target, targetHref) => { seen.push(targetHref); });
  try {
    const opened = openMailPartAnchor(anchor, { revision: "rev-7" });
    assert.equal(opened, href);
    assert.deepEqual(seen, [href]);
  } finally {
    stop();
  }
});

test("parseMailPartRoute preserves literal '?' in query values and survives malformed percent-encoding", () => {
  const questionRoute = "#/mail/message/msg-q?mailbox=alice@openworkspace.test&part=text%2Fplain&offset=12&quote=Why?+Really?&revision=r1";
  const parsedQuestion = parseMailPartRoute(questionRoute);
  assert.equal(parsedQuestion.mailbox, "alice@openworkspace.test");
  assert.equal(parsedQuestion.message, "msg-q");
  assert.equal(parsedQuestion.revision, "r1");
  assert.equal(parsedQuestion.anchor?.startOffset, 12);
  assert.equal(parsedQuestion.anchor?.quote?.exact, "Why? Really?");

  // Malformed percent-encoding in route path must never throw URIError.
  const malformed = "#/mail/message/%E0%A4%A?mailbox=alice@openworkspace.test&part=text%2Fplain&offset=0&quote=Safe";
  const parsedMalformed = parseMailPartRoute(malformed);
  assert.equal(parsedMalformed.message, "%E0%A4%A");
  assert.equal(parsedMalformed.mailbox, "alice@openworkspace.test");
  assert.equal(parsedMalformed.anchor?.quote?.exact, "Safe");
});

test("resolveMailPartTarget falls through to mail.anchor.resolve when passageId lookup returns 404 and direct anchor exists", async () => {
  const originalFetch = globalThis.fetch;
  const originalResolve = mailApi.resolveAnchor;
  let resolveCalls = 0;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: "not_found", message: "Not found." } }), {
    status: 404,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  mailApi.resolveAnchor = async (input) => {
    resolveCalls++;
    return {
      status: "unavailable",
      pinned: {
        resource: { workspace: "default", type: MAIL_MESSAGE_RESOURCE, id: JSON.stringify([input.mailbox, input.message]) },
        anchor: { kind: "mailPart", mailboxId: input.mailbox, messageId: input.message, mimePart: input.mimePart, startOffset: input.startOffset },
      },
      reason: "deleted",
      unavailableReason: "deleted",
    };
  };
  try {
    const result = await resolveMailPartTarget({
      passageId: "missing-passage-id",
      anchor: {
        kind: "mailPart",
        mailboxId: "alice@openworkspace.test",
        messageId: "msg-deleted",
        mimePart: MAIL_PLAIN_MIME_PART,
        startOffset: 0,
      },
    });
    assert.equal(resolveCalls, 1);
    assert.equal(result?.status, "unavailable");
    assert.equal(result?.reason, "deleted");
  } finally {
    globalThis.fetch = originalFetch;
    mailApi.resolveAnchor = originalResolve;
  }
});
