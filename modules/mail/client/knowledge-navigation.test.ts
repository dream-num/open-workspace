import assert from "node:assert/strict";
import { test } from "node:test";
import { MAIL_PLAIN_MIME_PART } from "@open-workspace/mail-contracts";
import {
  mailPartAnchorHref,
  mailPassageNavigation,
  openMailPartAnchor,
  parseMailPartRoute,
  registerMailPassageNavigation,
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
