import assert from "node:assert/strict";
import { test } from "node:test";
import { domainOfAddress, normalizeTrustedDomain } from "./trusted-domains.ts";

test("normalizeTrustedDomain accepts valid external domains and rejects malformed values", () => {
  assert.equal(normalizeTrustedDomain("Partner.Example"), "partner.example");
  assert.equal(normalizeTrustedDomain("  sub.partner-1.co.uk  "), "sub.partner-1.co.uk");
  assert.equal(normalizeTrustedDomain("Partner.XN--P1AI"), "partner.xn--p1ai");
  assert.equal(normalizeTrustedDomain("sub.partner.example") !== normalizeTrustedDomain("partner.example"), true);
  assert.equal(normalizeTrustedDomain(""), undefined);
  assert.equal(normalizeTrustedDomain("localhost"), undefined);
  assert.equal(normalizeTrustedDomain("partner.example."), undefined);
  assert.equal(normalizeTrustedDomain("partner.xn--p1ai-"), undefined);
  assert.equal(normalizeTrustedDomain("https://partner.example"), undefined);
  assert.equal(normalizeTrustedDomain("ada@partner.example"), undefined);
  assert.equal(normalizeTrustedDomain("-bad.example"), undefined);
});

test("domainOfAddress extracts the normalized domain from single bare email addresses and rejects injections", () => {
  assert.equal(domainOfAddress("Grace@Partner.Example"), "partner.example");
  assert.equal(domainOfAddress("grace@partner.xn--p1ai"), "partner.xn--p1ai");
  assert.equal(domainOfAddress("grace@sub.partner.example"), "sub.partner.example");
  assert.notEqual(domainOfAddress("grace@sub.partner.example"), "partner.example");
  assert.equal(domainOfAddress("grace@partner.example."), undefined);
  assert.equal(domainOfAddress("victim@evil.example@partner.example"), undefined);
  assert.equal(domainOfAddress("Evil <mallory@evil.example>, grace@partner.example"), undefined);
  assert.equal(domainOfAddress("\"grace\" <grace@partner.example>"), undefined);
  assert.equal(domainOfAddress("grace@partner.example;mallory@evil.example"), undefined);
  assert.equal(domainOfAddress("grace\r\n@partner.example"), undefined);
  assert.equal(domainOfAddress("no-domain"), undefined);
  assert.equal(domainOfAddress("@partner.example"), undefined);
  assert.equal(domainOfAddress("grace@"), undefined);
  assert.equal(domainOfAddress(undefined), undefined);
});
