import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectMailBrand,
  detectMailBrandFromDomainOrHost,
  IMAP_PROVIDER_PRESETS,
  MAIL_BRAND_IDS,
  mailBrandLabelKey,
  presetForAddress,
} from "./provider-brands.ts";

test("detectMailBrand recognizes OAuth providers, well-known consumer domains, and corporate mail hosts", () => {
  assert.equal(detectMailBrand({ provider: "gmail", address: "ada@acme.com" }), "gmail");
  assert.equal(detectMailBrand({ provider: "microsoft", address: "ada@acme.com" }), "microsoft");
  assert.equal(detectMailBrand({ address: "ada@gmail.com" }), "gmail");
  assert.equal(detectMailBrand({ address: "ada@outlook.com" }), "outlook");
  assert.equal(detectMailBrand({ address: "ada@icloud.com" }), "icloud");
  assert.equal(detectMailBrand({ address: "ada@qq.com" }), "qq");
  assert.equal(detectMailBrand({ address: "ada@foxmail.com" }), "qq");
  assert.equal(detectMailBrand({ address: "ada@aliyun.com" }), "aliyun");
  assert.equal(detectMailBrand({ address: "ada@yahoo.co.jp" }), "yahoo");
  assert.equal(detectMailBrand({ address: "ada@proton.me" }), "proton");
  assert.equal(detectMailBrand({ address: "ada@zoho.com" }), "zoho");
  assert.equal(detectMailBrand({ address: "ada@gmx.de" }), "gmx");
  assert.equal(detectMailBrand({ address: "ada@yandex.ru" }), "yandex");
  assert.equal(detectMailBrand({ address: "ada@mail.ru" }), "mailru");
  assert.equal(detectMailBrand({ address: "ada@tuta.com" }), "tuta");
  assert.equal(detectMailBrand({ address: "ada@sina.com" }), "sina");

  // Custom corporate domains resolve via their IMAP/SMTP host name.
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.feishu.cn" }), "feishu");
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.larksuite.com" }), "feishu");
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.exmail.qq.com" }), "qq");
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.qiye.aliyun.com" }), "aliyun");
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.mxhichina.com" }), "aliyun");
  assert.equal(detectMailBrand({ address: "alice@univer.ai", host: "imap.dingtalk.com" }), "dingtalk");
  assert.equal(detectMailBrand({ host: "tga82hx5sjy8.fips.wmjb.mail-manager-smtp.amazonaws.com" }), "aws-ses");
  assert.equal(detectMailBrand({ host: "email-smtp.us-east-1.amazonaws.com" }), "aws-ses");

  // Unrecognized or local test addresses return undefined.
  assert.equal(detectMailBrand({ address: "alice@openworkspace.test" }), undefined);
  assert.equal(detectMailBrand({ address: "ada@imap.example", host: "127.0.0.1" }), undefined);
  assert.equal(detectMailBrandFromDomainOrHost("localhost"), undefined);
});

test("presetForAddress returns matching IMAP/SMTP defaults and every brand has a label key", () => {
  const qq = presetForAddress("team@qq.com");
  assert.equal(qq?.brand, "qq");
  assert.equal(qq?.imap.host, "imap.qq.com");
  assert.equal(qq?.smtp.host, "smtp.qq.com");

  const icloud = presetForAddress("team@icloud.com");
  assert.equal(icloud?.brand, "icloud");
  assert.equal(icloud?.imap.host, "imap.mail.me.com");
  assert.equal(icloud?.smtp.security, "starttls");

  assert.equal(presetForAddress("ada@imap.example"), undefined);
  assert.ok(IMAP_PROVIDER_PRESETS.length >= 8);
  for (const id of MAIL_BRAND_IDS) {
    assert.ok(mailBrandLabelKey(id).startsWith("mail."));
  }
});
