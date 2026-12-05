import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesAuditFamily, redactSearchQuery } from "./audit-families.ts";

test("redactSearchQuery strips control chars, redacts secrets/tokens/cards, and caps length", () => {
  const clean = redactSearchQuery("  quarterly\nrevenue   report  ");
  assert.deepEqual(clean, { queryPreview: "quarterly revenue report", redacted: false });

  const withSecrets = redactSearchQuery("find password=MySecret123 Bearer abcdefghij123456 sk-live_1234567890abcdef owscim_tok123456789");
  assert.equal(withSecrets.redacted, true);
  assert.doesNotMatch(withSecrets.queryPreview, /MySecret123|abcdefghij123456|sk-live_|owscim_/);
  assert.match(withSecrets.queryPreview, /\[REDACTED\]/);

  const withCard = redactSearchQuery("invoice 4532-1111-2222-3333 paid");
  assert.equal(withCard.redacted, true);
  assert.doesNotMatch(withCard.queryPreview, /4532-1111/);

  const withJwt = redactSearchQuery("debug eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c done");
  assert.equal(withJwt.redacted, true);
  assert.doesNotMatch(withJwt.queryPreview, /eyJhbGci|SflKxwRJS/);
  assert.equal(withJwt.queryPreview, "debug [REDACTED] done");

  const withShortNumbers = redactSearchQuery("ticket 2026-04-12 ref 12345678");
  assert.equal(withShortNumbers.redacted, false);
  assert.equal(withShortNumbers.queryPreview, "ticket 2026-04-12 ref 12345678");

  const long = redactSearchQuery("a".repeat(200));
  assert.equal(long.queryPreview.length, 120);
  assert.ok(long.queryPreview.endsWith("…"));
});

test("matchesAuditFamily classifies records across all six S15 audit families", () => {
  assert.equal(matchesAuditFamily({ capability: "mail.message.send" }, "email"), true);
  assert.equal(matchesAuditFamily({ capability: "mail.org.rule.execute" }, "email"), true);
  assert.equal(matchesAuditFamily({ capability: "mail.org.rule.execute" }, "rules"), true);
  assert.equal(matchesAuditFamily({ capability: "organization.group.member.add" }, "groups"), true);
  assert.equal(matchesAuditFamily({ capability: "organization.group.department.sync" }, "groups"), true);
  assert.equal(matchesAuditFamily({ capability: "organization.audience.create" }, "groups"), true);
  assert.equal(matchesAuditFamily({ capability: "identity.scim.group.update" }, "groups"), true);
  assert.equal(matchesAuditFamily({ capability: "knowledge.search" }, "search"), true);
  assert.equal(matchesAuditFamily({ capability: "knowledge.notebook.ask" }, "search"), true);
  assert.equal(matchesAuditFamily({ capability: "organization.member.profile.update" }, "profile"), true);
  assert.equal(matchesAuditFamily({ capability: "organization.department.import.csv" }, "profile"), true);
  assert.equal(matchesAuditFamily({ capability: "identity.scim.user.update" }, "profile"), true);
  assert.equal(
    matchesAuditFamily({
      capability: "admin.setting.change",
      operation: { profileChange: { changeKind: "directory_visibility", fields: ["organization.directoryVisibility"] } },
    }, "profile"),
    true,
  );
  assert.equal(matchesAuditFamily({ capability: "admin.setting.change" }, "profile"), false);
  assert.equal(matchesAuditFamily({ capability: "admin.retention.deleted" }, "rules"), true);
  assert.equal(matchesAuditFamily({ capability: "automation.flow.execute" }, "rules"), true);
  assert.equal(matchesAuditFamily({ capability: "admin.export.create" }, "takeout"), true);
  assert.equal(matchesAuditFamily({ capability: "admin.export.personal.create" }, "takeout"), true);
  assert.equal(matchesAuditFamily({ capability: "admin.export.expire" }, "takeout"), true);
  assert.equal(matchesAuditFamily({ capability: "drive.folder.create" }, "takeout"), false);
});
