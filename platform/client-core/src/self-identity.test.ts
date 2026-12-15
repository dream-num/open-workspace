import assert from "node:assert/strict";
import { test } from "node:test";
import { OWN_ACCOUNTS } from "@open-workspace/core/accounts";
import type { Session } from "@open-workspace/core/api";
import {
  accountDisplayName,
  accountPillName,
  formatIdentityDetails,
  hasWorkspaceAccounts,
  workspaceRoleMessage,
} from "./self-identity.ts";

const oidcMethods: Session["methods"] = [{ id: "oidc", kind: "oidc", name: "Directory", start: "/workspace-api/sign-in/oidc" }];
const ownMethods: Session["methods"] = [{ id: OWN_ACCOUNTS, kind: "password", name: "Open Workspace account" }];
const localMethods: Session["methods"] = [{ id: "local", kind: "local", name: "Local workspace" }];

const makeSession = (
  methods: Session["methods"],
  user: { id: string; name: string; email?: string },
  role: "owner" | "admin" | "member" | "guest" = "member",
): Session => ({
  methods,
  principal: {
    user,
    kind: "person",
    scopes: ["read", "write"],
    workspace: { id: "ws-1", name: "Acme", role },
  },
});

test("hasWorkspaceAccounts recognizes external providers and built-in password accounts", () => {
  assert.equal(hasWorkspaceAccounts(makeSession(oidcMethods, { id: "u1", name: "Leon LL" })), true);
  assert.equal(hasWorkspaceAccounts(makeSession(ownMethods, { id: "u1", name: "Leon LL" })), true);
  assert.equal(hasWorkspaceAccounts(makeSession(localMethods, { id: "local-user", name: "Local user" })), false);
  assert.equal(hasWorkspaceAccounts(null), false);
});

test("accountPillName shows personal display names and falls back to bare avatar when unset or local", () => {
  assert.equal(accountPillName(makeSession(ownMethods, { id: "u1", name: "  Leon LL  ", email: "leon@threadin.io" })), "Leon LL");
  assert.equal(accountPillName(makeSession(oidcMethods, { id: "u1", name: "Ada Lovelace", email: "ada@example.com" })), "Ada Lovelace");
  // Unset or whitespace-only name falls back to avatar only.
  assert.equal(accountPillName(makeSession(ownMethods, { id: "u1", name: "   ", email: "leon@threadin.io" })), "");
  // When an identity provider sets the name to the email address, avoid showing an email inside the pill.
  assert.equal(accountPillName(makeSession(oidcMethods, { id: "u1", name: "leon@threadin.io", email: "leon@threadin.io" })), "");
  // Local single-person workspace never shows a named pill.
  assert.equal(accountPillName(makeSession(localMethods, { id: "local-user", name: "Local user" })), "");
  // The first real account on an accounts deployment may inherit the local-user id, and still shows their personal name.
  assert.equal(accountPillName(makeSession(ownMethods, { id: "local-user", name: "Ada Lovelace", email: "ada@example.com" })), "Ada Lovelace");
});

test("accountDisplayName, workspaceRoleMessage and formatIdentityDetails format identity fields cleanly", () => {
  const translate = (key: string) => `t(${key})`;
  assert.equal(accountDisplayName({ id: "u1", name: "Leon LL", email: "leon@threadin.io" }, true, translate), "Leon LL");
  assert.equal(accountDisplayName({ id: "u1", name: "  ", email: "leon@threadin.io" }, true, translate), "leon@threadin.io");
  assert.equal(accountDisplayName({ id: "u1", name: "" }, true, translate), "t(workspace.account)");
  assert.equal(accountDisplayName({ id: "local-user", name: "Local user" }, false, translate), "t(workspace.localUser)");
  assert.equal(accountDisplayName({ id: "local-user", name: "Alex" }, false, translate), "Alex");
  assert.equal(accountDisplayName({ id: "local-user", name: "Local user" }, true, translate), "Local user");

  assert.equal(workspaceRoleMessage("owner"), "workspace.account.role.owner");
  assert.equal(workspaceRoleMessage("admin"), "workspace.account.role.admin");
  assert.equal(workspaceRoleMessage("member"), "workspace.account.role.member");
  assert.equal(workspaceRoleMessage("guest"), "workspace.account.role.guest");
  assert.equal(workspaceRoleMessage(undefined), undefined);

  assert.equal(formatIdentityDetails({ departmentPath: "/Engineering/Platform", title: "Staff Engineer" }), "Engineering / Platform · Staff Engineer");
  assert.equal(formatIdentityDetails({ departmentPath: "Engineering / Platform", title: "Staff Engineer" }), "Engineering / Platform · Staff Engineer");
  assert.equal(formatIdentityDetails({ departmentPath: "/Engineering" }), "Engineering");
  assert.equal(formatIdentityDetails({ title: "Designer" }), "Designer");
  assert.equal(formatIdentityDetails({ departmentPath: " / ", title: "" }), "");
  assert.equal(formatIdentityDetails(null), "");
});
