import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isCodeConnectorSource,
  isCopilotScope,
  isCrmConnectorProtocol,
  isOutboundWorkspaceContentMode,
  isOutsideConnectionCategory,
  isValidGithubRepository,
  normalizeCodePath,
} from "./outside-connections.ts";

test("outside connection guards validate categories, modes, scopes, protocols and sources", () => {
  assert.equal(isOutsideConnectionCategory("crm"), true);
  assert.equal(isOutsideConnectionCategory("code"), true);
  assert.equal(isOutsideConnectionCategory("search"), true);
  assert.equal(isOutsideConnectionCategory("general"), true);
  assert.equal(isOutsideConnectionCategory("salesforce"), false);

  assert.equal(isOutboundWorkspaceContentMode("none"), true);
  assert.equal(isOutboundWorkspaceContentMode("titles"), true);
  assert.equal(isOutboundWorkspaceContentMode("excerpts"), true);
  assert.equal(isOutboundWorkspaceContentMode("full"), false);

  assert.equal(isCopilotScope("personal"), true);
  assert.equal(isCopilotScope("organization"), true);
  assert.equal(isCopilotScope("public"), false);

  assert.equal(isCrmConnectorProtocol("rest"), true);
  assert.equal(isCrmConnectorProtocol("webhook"), true);
  assert.equal(isCrmConnectorProtocol("mcp"), true);
  assert.equal(isCrmConnectorProtocol("soap"), false);

  assert.equal(isCodeConnectorSource("github"), true);
  assert.equal(isCodeConnectorSource("upload"), true);
  assert.equal(isCodeConnectorSource("ftp"), false);
});

test("normalizeCodePath cleans valid relative paths and refuses traversal or absolute paths", () => {
  assert.equal(normalizeCodePath("src/index.ts"), "src/index.ts");
  assert.equal(normalizeCodePath("./src//utils/math.ts"), "src/utils/math.ts");
  assert.equal(normalizeCodePath("src\\nested\\file.ts"), "src/nested/file.ts");
  assert.equal(normalizeCodePath("../secret.env"), undefined);
  assert.equal(normalizeCodePath("src/../../etc/passwd"), undefined);
  assert.equal(normalizeCodePath("/etc/passwd"), undefined);
  assert.equal(normalizeCodePath("C:/windows/system.ini"), undefined);
  assert.equal(normalizeCodePath("bad\u0000name.ts"), undefined);
  assert.equal(normalizeCodePath("   "), undefined);
});

test("isValidGithubRepository validates owner/repo format and refuses traversal segments", () => {
  assert.equal(isValidGithubRepository("dream-num/open-workspace"), true);
  assert.equal(isValidGithubRepository("acme/app.v2"), true);
  assert.equal(isValidGithubRepository("not-a-repo"), false);
  assert.equal(isValidGithubRepository("https://github.com/a/b"), false);
  assert.equal(isValidGithubRepository("a/b/c"), false);
  assert.equal(isValidGithubRepository("../user"), false);
  assert.equal(isValidGithubRepository("owner/.."), false);
  assert.equal(isValidGithubRepository("./.."), false);
  assert.equal(isValidGithubRepository("./repo"), false);
  assert.equal(isValidGithubRepository("owner/."), false);
  assert.equal(isValidGithubRepository("a..b/repo"), false);
  assert.equal(isValidGithubRepository("owner/a..b"), false);
});
