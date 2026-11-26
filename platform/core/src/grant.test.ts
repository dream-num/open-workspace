import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvedGrantItem, grantActs, grantEnd, grantResourceKinds, isFixtureGrantResourceKind, isGrantAct, isGrantResourceKind, isStoredGrantResourceKind,
  validAuthorizationDetails, type AuthorizationDetail,
} from "./grant.ts";

test("the shared vocabularies recognize exact grant words and the acts already declared by modules", () => {
  for (const act of ["read_freebusy", "write_worktree", "merge_worktree", "send_as", "forward",
    "change_guests", "add_guest", "remove_guest", "send_invitation"]) {
    assert.ok(isGrantAct(act), act);
  }
  for (const id of ["drive.file.read", "office.sheet.write", "organization.organization.get"]) assert.equal(isGrantAct(id), false, id);
  for (const kind of ["calendar.calendar", "mail.attachment", "office.worktree", "office.input", "drive.file", "organization.organization", "organization.member"]) {
    assert.ok(isGrantResourceKind(kind), kind);
  }
  for (const word of ["", "read ", "DRIVE.FILE.READ", "drive.file.*", "unknown"]) {
    assert.equal(isGrantAct(word), false);
    assert.equal(isGrantResourceKind(word), false);
  }
  assert.equal(isGrantAct("drive.file"), false);
  assert.equal(isGrantResourceKind("drive.file.read"), false);
});

test("the vocabulary distinguishes mail routes, workspace settings, module enablement and model spending", () => {
  for (const kind of ["mail.server", "workspace.setting", "workspace.module", "models.use"]) {
    assert.ok(isGrantResourceKind(kind), kind);
    assert.ok(isStoredGrantResourceKind(kind), kind);
  }
  for (const act of ["change", "turn", "spend", "call_paid", "export"]) assert.ok(isGrantAct(act), act);
});

test("only test.fixture is marked as a fixture resource kind, and it is stored", () => {
  assert.deepEqual(grantResourceKinds.filter(isFixtureGrantResourceKind), ["test.fixture"]);
  assert.equal(isStoredGrantResourceKind("test.fixture"), true);
  assert.equal(isFixtureGrantResourceKind("unknown"), false);
});

test("each grant vocabulary lists its words once", () => {
  assert.ok(grantActs.every((act, index) => grantActs.indexOf(act) === index));
  assert.ok(grantResourceKinds.every((kind, index) => grantResourceKinds.indexOf(kind) === index));
});

test("only caller-supplied Office input is exempt from a stored-resource grant", () => {
  assert.deepEqual(grantResourceKinds.filter(kind => !isStoredGrantResourceKind(kind)), ["office.input"]);
  assert.equal(isStoredGrantResourceKind("unknown"), true);
});

test("rich authorization binds every requested action to one resource kind", () => {
  const detail: AuthorizationDetail = { type: "open_workspace_grant", actions: ["read", "edit"], resource: { kind: "sheet" } };
  assert.equal(validAuthorizationDetails([detail]), true);
  assert.equal(validAuthorizationDetails([{ ...detail, actions: [] }]), false);
  assert.equal(validAuthorizationDetails([{ ...detail, resource: { type: "sheet" } }]), false);
  const item = approvedGrantItem(detail, "P1D", { id: "i", grant: "g", grantedBy: "ada" }, () => 10);
  assert.deepEqual(item.acts, detail.actions);
  assert.equal(item.expiresAt, 86400010);
  assert.equal(grantEnd("once", () => 10), undefined);
  assert.equal(grantEnd("until_revoked", () => 10), undefined);
});
