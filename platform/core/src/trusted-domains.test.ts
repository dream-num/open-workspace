import assert from "node:assert/strict";
import { test } from "node:test";
import { domainOfAddress, normalizeTrustedDomain } from "./trusted-domains.ts";

test("normalizeTrustedDomain accepts valid external domains and rejects malformed values", () => {
  assert.equal(normalizeTrustedDomain("Partner.Example"), "partner.example");
  assert.equal(normalizeTrustedDomain("  sub.partner-1.co.uk  "), "sub.partner-1.co.uk");
  assert.equal(normalizeTrustedDomain(""), undefined);
  assert.equal(normalizeTrustedDomain("localhost"), undefined);
  assert.equal(normalizeTrustedDomain("partner.example."), undefined);
  assert.equal(normalizeTrustedDomain("https://partner.example"), undefined);
  assert.equal(normalizeTrustedDomain("ada@partner.example"), undefined);
  assert.equal(normalizeTrustedDomain("-bad.example"), undefined);
});

test("domainOfAddress extracts the normalized domain from email addresses", () => {
  assert.equal(domainOfAddress("Grace@Partner.Example"), "partner.example");
  assert.equal(domainOfAddress("no-domain"), undefined);
  assert.equal(domainOfAddress("@partner.example"), undefined);
  assert.equal(domainOfAddress("grace@"), undefined);
  assert.equal(domainOfAddress(undefined), undefined);
});
