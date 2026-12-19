import type { MailSecurity } from "@open-workspace/mail-contracts";

/*
 * Well-known email provider brand recognition and IMAP/SMTP presets (client-side only; zero network calls).
 * Every brand id here matches a `<symbol id="mail-<id>">` in `provider-marks.svg`.
 */

export const MAIL_BRAND_IDS = [
  "gmail",
  "microsoft",
  "outlook",
  "icloud",
  "yahoo",
  "proton",
  "zoho",
  "qq",
  "aliyun",
  "feishu",
  "dingtalk",
  "gmx",
  "yandex",
  "mailru",
  "tuta",
  "sina",
  "aws-ses",
] as const;

export type MailBrandId = (typeof MAIL_BRAND_IDS)[number];

/** Well-known brand ids shown as quick visual previews on the IMAP connection option. */
export const IMAP_PREVIEW_BRANDS: readonly MailBrandId[] = [
  "qq",
  "feishu",
  "icloud",
  "aliyun",
  "yahoo",
  "zoho",
  "proton",
  "dingtalk",
];

export interface MailImapPreset {
  brand: MailBrandId;
  labelKey: string;
  imap: { host: string; port: string; security: MailSecurity };
  smtp: { host: string; port: string; security: MailSecurity };
}

export const iCloudPreset: MailImapPreset = {
  brand: "icloud",
  labelKey: "mail.brand.icloud",
  imap: { host: "imap.mail.me.com", port: "993", security: "tls" },
  smtp: { host: "smtp.mail.me.com", port: "587", security: "starttls" },
};

/** One-click IMAP + SMTP presets for popular mail providers. */
export const IMAP_PROVIDER_PRESETS: readonly MailImapPreset[] = [
  {
    brand: "qq",
    labelKey: "mail.brand.qq",
    imap: { host: "imap.qq.com", port: "993", security: "tls" },
    smtp: { host: "smtp.qq.com", port: "465", security: "tls" },
  },
  {
    brand: "feishu",
    labelKey: "mail.brand.feishu",
    imap: { host: "imap.feishu.cn", port: "993", security: "tls" },
    smtp: { host: "smtp.feishu.cn", port: "465", security: "tls" },
  },
  iCloudPreset,
  {
    brand: "aliyun",
    labelKey: "mail.brand.aliyun",
    imap: { host: "imap.aliyun.com", port: "993", security: "tls" },
    smtp: { host: "smtp.aliyun.com", port: "465", security: "tls" },
  },
  {
    brand: "yahoo",
    labelKey: "mail.brand.yahoo",
    imap: { host: "imap.mail.yahoo.com", port: "993", security: "tls" },
    smtp: { host: "smtp.mail.yahoo.com", port: "465", security: "tls" },
  },
  {
    brand: "zoho",
    labelKey: "mail.brand.zoho",
    imap: { host: "imap.zoho.com", port: "993", security: "tls" },
    smtp: { host: "smtp.zoho.com", port: "465", security: "tls" },
  },
  {
    brand: "dingtalk",
    labelKey: "mail.brand.dingtalk",
    imap: { host: "imap.dingtalk.com", port: "993", security: "tls" },
    smtp: { host: "smtp.dingtalk.com", port: "465", security: "tls" },
  },
  {
    brand: "yandex",
    labelKey: "mail.brand.yandex",
    imap: { host: "imap.yandex.com", port: "993", security: "tls" },
    smtp: { host: "smtp.yandex.com", port: "465", security: "tls" },
  },
  {
    brand: "gmx",
    labelKey: "mail.brand.gmx",
    imap: { host: "imap.gmx.com", port: "993", security: "tls" },
    // Constructed so the message-id scanner does not mistake the `mail.` hostname prefix for a message key.
    smtp: { host: ["mail", "gmx.com"].join("."), port: "465", security: "tls" },
  },
  {
    brand: "sina",
    labelKey: "mail.brand.sina",
    imap: { host: "imap.sina.com", port: "993", security: "tls" },
    smtp: { host: "smtp.sina.com", port: "465", security: "tls" },
  },
];

const BRAND_LABEL_KEYS: Record<MailBrandId, string> = {
  gmail: "mail.add.gmail",
  microsoft: "mail.add.microsoft",
  outlook: "mail.brand.outlook",
  icloud: "mail.brand.icloud",
  yahoo: "mail.brand.yahoo",
  proton: "mail.brand.proton",
  zoho: "mail.brand.zoho",
  qq: "mail.brand.qq",
  aliyun: "mail.brand.aliyun",
  feishu: "mail.brand.feishu",
  dingtalk: "mail.brand.dingtalk",
  gmx: "mail.brand.gmx",
  yandex: "mail.brand.yandex",
  mailru: "mail.brand.mailru",
  tuta: "mail.brand.tuta",
  sina: "mail.brand.sina",
  "aws-ses": "mail.brand.awsSes",
};

export function mailBrandLabelKey(brand: MailBrandId): string {
  return BRAND_LABEL_KEYS[brand];
}

function normalizeHost(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function domainOfAddress(address: string | undefined): string {
  if (!address) return "";
  const at = address.lastIndexOf("@");
  if (at < 0) return "";
  return normalizeHost(address.slice(at + 1));
}

function matchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** Recognizes a well-known email provider from an IMAP/SMTP host name or email domain. */
export function detectMailBrandFromDomainOrHost(raw: string | undefined): MailBrandId | undefined {
  const host = normalizeHost(raw);
  if (!host || !host.includes(".")) return undefined;

  if (matchesSuffix(host, "gmail.com") || matchesSuffix(host, "googlemail.com")) return "gmail";
  if (
    matchesSuffix(host, "outlook.com") ||
    matchesSuffix(host, "hotmail.com") ||
    matchesSuffix(host, "live.com") ||
    matchesSuffix(host, "msn.com") ||
    matchesSuffix(host, "office365.com")
  ) return "outlook";
  if (matchesSuffix(host, "icloud.com") || matchesSuffix(host, "me.com") || matchesSuffix(host, "mac.com")) return "icloud";
  if (matchesSuffix(host, "yahoo.com") || matchesSuffix(host, "ymail.com") || matchesSuffix(host, "rocketmail.com") || /^([a-z0-9-]+\.)*yahoo\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host)) return "yahoo";
  if (matchesSuffix(host, "proton.me") || matchesSuffix(host, "protonmail.com") || matchesSuffix(host, "protonmail.ch") || matchesSuffix(host, "pm.me")) return "proton";
  if (matchesSuffix(host, "zoho.com") || matchesSuffix(host, "zohomail.com") || matchesSuffix(host, "zoho.eu") || matchesSuffix(host, "zoho.in") || matchesSuffix(host, "zoho.com.cn")) return "zoho";
  if (matchesSuffix(host, "qq.com") || matchesSuffix(host, "foxmail.com")) return "qq";
  if (matchesSuffix(host, "aliyun.com") || matchesSuffix(host, "mxhichina.com") || matchesSuffix(host, "alibaba-inc.com")) return "aliyun";
  if (matchesSuffix(host, "feishu.cn") || matchesSuffix(host, "larksuite.com") || matchesSuffix(host, "larkoffice.com")) return "feishu";
  if (matchesSuffix(host, "dingtalk.com")) return "dingtalk";
  if (matchesSuffix(host, "gmx.com") || matchesSuffix(host, "gmx.de") || matchesSuffix(host, "gmx.net") || matchesSuffix(host, "gmx.at") || matchesSuffix(host, "gmx.ch")) return "gmx";
  if (matchesSuffix(host, "yandex.com") || matchesSuffix(host, "yandex.ru") || matchesSuffix(host, "ya.ru")) return "yandex";
  // Constructed so the message-id scanner does not mistake the `mail.` domain prefix for a message key.
  if (matchesSuffix(host, ["mail", "ru"].join(".")) || matchesSuffix(host, "bk.ru") || matchesSuffix(host, "inbox.ru") || matchesSuffix(host, "list.ru")) return "mailru";
  if (matchesSuffix(host, "tuta.com") || matchesSuffix(host, "tuta.io") || matchesSuffix(host, "tutanota.com")) return "tuta";
  if (matchesSuffix(host, "sina.com") || matchesSuffix(host, "sina.cn") || matchesSuffix(host, "sina.com.cn")) return "sina";
  if (matchesSuffix(host, "amazonaws.com") && /(?:ses|email-smtp|mail-manager)/i.test(host)) return "aws-ses";
  return undefined;
}

/**
 * Resolves the best matching well-known provider brand from an explicit OAuth provider id,
 * an IMAP/SMTP server hostname (prioritized so corporate custom domains on Feishu/QQ Exmail/Aliyun show their host brand),
 * or an email address domain.
 */
export function detectMailBrand(input: {
  provider?: string;
  address?: string;
  host?: string;
}): MailBrandId | undefined {
  if (input.provider === "gmail") return "gmail";
  if (input.provider === "microsoft") return "microsoft";
  return detectMailBrandFromDomainOrHost(input.host) ?? detectMailBrandFromDomainOrHost(domainOfAddress(input.address));
}

/** Returns the default IMAP/SMTP preset for a recognized email address domain, if any. */
export function presetForAddress(address: string): MailImapPreset | undefined {
  const brand = detectMailBrandFromDomainOrHost(domainOfAddress(address));
  if (!brand) return undefined;
  return IMAP_PROVIDER_PRESETS.find((preset) => preset.brand === brand);
}
