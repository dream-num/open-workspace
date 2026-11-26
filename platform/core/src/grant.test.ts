import assert from "node:assert/strict";
import { test } from "node:test";
import { approvedGrantItem, grantEnd, validAuthorizationDetails, type AuthorizationDetail } from "./grant.ts";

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
