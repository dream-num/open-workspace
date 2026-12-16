import assert from "node:assert/strict";
import { test } from "node:test";
import { connectorLanding } from "./connector-return.ts";

test("OAuth returns the sign-in outcome to both Studio and settings without rewriting unrelated destinations", () => {
  assert.equal(connectorLanding("/#/flows/connections", "connected"), "/#/flows/connections?signIn=connected");
  assert.equal(connectorLanding("/?pack=slack#/flows/connections/mine", "failed"), "/?pack=slack#/flows/connections/mine?signIn=failed");
  assert.equal(connectorLanding("/#/connections?app=sales", "connected"), "/#/connections?app=sales&signIn=connected");
  assert.equal(connectorLanding("/#/flows/f/abc", "connected"), "/#/flows/f/abc");
  assert.equal(connectorLanding("//example.org", "failed"), "/#/connections?signIn=failed");
});
