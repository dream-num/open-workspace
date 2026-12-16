import assert from "node:assert/strict";
import { test } from "node:test";
import { addressesOf, decodeWords, encodeWord, formatAddress, messageIdsOf, parseMessage, writeMessage } from "./mime.ts";

/* Messages as text (E3): what Mail writes for Gmail and SMTP reads back whole, and what other programs write is read. */

const message = {
  send: "s1", messageId: "m1@example.com", from: "ada@example.com", to: ["grace@example.org"], cc: ["hedy@example.org"], bcc: ["hidden@example.org"],
  subject: "Grüße – the March figures", text: "Hello Grace,\n\n.a line starting with a dot\nThe figures are attached.", inReplyTo: "earlier@example.org", references: ["first@example.org", "earlier@example.org"],
};

test("a message written with a file is read back with its headers, text and file", () => {
  const raw = writeMessage(message, [{ name: "März.csv", type: "text/csv", bytes: new TextEncoder().encode("month,total\nMarch,120\n") }], { date: new Date("2026-03-01T09:00:00Z") });
  const text = raw.toString("latin1");
  assert.doesNotMatch(text, /^Bcc:/m, "a message for SMTP carries no Bcc");
  // eslint-disable-next-line no-control-regex
  assert.match(text, /^[\x00-\x7f]*$/, "only ASCII leaves");
  const parsed = parseMessage(raw);
  assert.equal(parsed.header("subject"), message.subject);
  assert.deepEqual(addressesOf(parsed.header("to")), ["grace@example.org"]);
  assert.deepEqual(messageIdsOf(parsed.header("message-id")), ["m1@example.com"]);
  assert.deepEqual(messageIdsOf(parsed.header("references")), message.references);
  assert.equal(parsed.text, message.text);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].name, "März.csv");
  assert.equal(new TextDecoder().decode(parsed.attachments[0].bytes), "month,total\nMarch,120\n");
  assert.match(writeMessage(message, [], { bcc: true }).toString("latin1"), /^Bcc: hidden@example\.org$/m, "Gmail is given the Bcc to deliver");
});

test("other programs' messages are read: quoted-printable, another charset, encoded words, HTML only", () => {
  assert.equal(decodeWords("=?ISO-8859-1?Q?Caf=E9_cr=E8me?="), "Café crème");
  assert.equal(encodeWord("plain"), "plain");
  const raw = Buffer.from([
    "From: \"Carol\" <Carol@Example.com>", "To: ada@example.com, \"Bob B\" <bob@example.com>", "Subject: =?UTF-8?B?w5xiZXI=?= it", "Message-ID: <x@y>",
    "Content-Type: multipart/alternative; boundary=b1", "", "--b1", "Content-Type: text/html; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "",
    "<p>Caf=E9 at <b>noon</b></p>", "--b1--", "",
  ].join("\r\n"), "latin1");
  const parsed = parseMessage(raw);
  assert.equal(parsed.header("subject"), "Über it");
  assert.deepEqual(addressesOf(parsed.header("from")), ["carol@example.com"]);
  assert.deepEqual(addressesOf(parsed.header("to")), ["ada@example.com", "bob@example.com"]);
  assert.equal(parsed.text, "Café at noon");
  // Cut short, as a list reads only its start, the text it has is still read.
  assert.match(parseMessage(writeMessage({ ...message, text: "x".repeat(5000) }, []).subarray(0, 900)).text, /^x+$/);
});

test("a message's HTML, a picture it shows by Content-ID and an attached message are read apart (E4)", () => {
  const raw = Buffer.from([
    "From: carol@example.com", "To: bob@example.com", "Subject: With a picture", "Content-Type: multipart/mixed; boundary=outer", "",
    "--outer", "Content-Type: multipart/related; boundary=rel", "",
    "--rel", "Content-Type: text/html; charset=utf-8", "", "<p>See <img src=\"cid:logo@x\"></p>",
    "--rel", "Content-Type: image/png", "Content-ID: <logo@x>", "Content-Transfer-Encoding: base64", "", Buffer.from("png-bytes").toString("base64"),
    "--rel--", "",
    "--outer", "Content-Type: message/rfc822", "Content-Disposition: attachment", "", "From: a@example.com", "Subject: Inner", "", "Inner text",
    "--outer--", "",
  ].join("\r\n"));
  const parsed = parseMessage(raw);
  assert.equal(parsed.html, "<p>See <img src=\"cid:logo@x\"></p>");
  assert.equal(parsed.text, "See");
  assert.deepEqual(parsed.attachments.map((file) => [file.part, file.name, file.type, file.cid ?? "", Boolean(file.inline)]), [
    ["1.2", "attachment", "image/png", "logo@x", true], ["2", "message.eml", "message/rfc822", "", false],
  ]);
  assert.equal(parseMessage(parsed.attachments[1].bytes).header("subject"), "Inner");
});

test("writeMessage writes multipart/alternative for formatted HTML with and without attachments", () => {
  const html = "<p>Hello <strong>team</strong></p>";
  const plainOnly = writeMessage({ messageId: "alt-1@openworkspace.test", from: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Formatted", text: "Hello team", html }, []);
  const parsedAlt = parseMessage(plainOnly);
  assert.equal(parsedAlt.text, "Hello team");
  assert.equal(parsedAlt.html, html);
  assert.equal(parsedAlt.attachments.length, 0);

  const withFile = writeMessage(
    { messageId: "alt-2@openworkspace.test", from: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Formatted with file", text: "Hello team", html },
    [{ name: "brief.txt", type: "text/plain", bytes: Buffer.from("note") }],
  );
  const parsedMixed = parseMessage(withFile);
  assert.equal(parsedMixed.text, "Hello team");
  assert.equal(parsedMixed.html, html);
  assert.equal(parsedMixed.attachments.length, 1);
  assert.equal(parsedMixed.attachments[0].name, "brief.txt");
});

test("formatAddress formats ASCII, special-character and UTF-8 sender display names", () => {
  assert.equal(formatAddress("no-reply@univer.ai"), "no-reply@univer.ai");
  assert.equal(formatAddress("no-reply@univer.ai", "Univer Workspace"), "Univer Workspace <no-reply@univer.ai>");
  assert.equal(formatAddress("no-reply@univer.ai", "Univer, Inc."), '"Univer, Inc." <no-reply@univer.ai>');
  assert.match(formatAddress("no-reply@univer.ai", "Univer \u5de5\u4f5c\u533a"), /^=\?UTF-8\?B\?.+\?= <no-reply@univer\.ai>$/);
});
