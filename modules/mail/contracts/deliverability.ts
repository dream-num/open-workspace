import type { EventDefinition } from "@open-workspace/core/event";

/*
 * BP42 Mail deliverability contracts: live DNS verification (MX, SPF, DKIM, DMARC, PTR/FCrDNS,
 * MTA-STS, TLS-RPT, optional BIMI), actionable copy-paste DNS records, spam/refusal warnings,
 * and outbound diagnostic test-send outcomes.
 */

export const deliverabilityStatuses = ["pass", "warn", "fail"] as const;
export type DeliverabilityStatus = (typeof deliverabilityStatuses)[number];

export const deliverabilityCheckIds = ["mx", "spf", "dkim", "dmarc", "ptr", "mta_sts", "tls_rpt", "bimi"] as const;
export type DeliverabilityCheckId = (typeof deliverabilityCheckIds)[number];

export const deliverabilityRecordTypes = ["MX", "TXT", "PTR", "A", "AAAA"] as const;
export type DeliverabilityRecordType = (typeof deliverabilityRecordTypes)[number];

/** One copy-paste DNS record an administrator publishes at their DNS provider. */
export interface DeliverabilityDnsRecord {
  purpose: DeliverabilityCheckId;
  required: boolean;
  host: string;
  type: DeliverabilityRecordType;
  priority?: number;
  value: string;
  note?: string;
}

/** One live deliverability verification check result with observed DNS values and remediation. */
export interface DeliverabilityCheck {
  id: DeliverabilityCheckId;
  label: string;
  status: DeliverabilityStatus;
  required: boolean;
  summary: string;
  detail?: string;
  remediation?: string;
  observed?: string[];
  expected?: DeliverabilityDnsRecord;
}

/** Full deliverability report for one organization mail domain. */
export interface DeliverabilityReport {
  domain: string;
  checkedAt: number;
  mailHost?: string;
  domainVerified: boolean;
  onMailServer: boolean;
  status: DeliverabilityStatus;
  score: number;
  warnings: string[];
  checks: DeliverabilityCheck[];
  records: DeliverabilityDnsRecord[];
}

/** Expected DNS records blueprint for an organization mail domain without performing live queries. */
export interface DeliverabilityRecordsAnswer {
  domain: string;
  mailHost?: string;
  domainVerified: boolean;
  onMailServer: boolean;
  records: DeliverabilityDnsRecord[];
}

/** Result of an administrator's outbound diagnostic test send. */
export interface DeliverabilityTestSendOutcome {
  ok: boolean;
  from: string;
  to: string;
  domain: string;
  route: "stalwart" | "gateway";
  messageId: string;
  submission?: string;
  envId?: string;
  detail: string;
  preflightStatus?: DeliverabilityStatus;
  preflightWarnings: string[];
}

const str = (description: string) => ({ type: "string", description });

export const mailDeliverabilityEvents: EventDefinition[] = [
  {
    type: "mail.deliverability.checked",
    version: 1,
    description: "An administrator ran a live DNS deliverability verification check for an organization mail domain.",
    data: {
      type: "object",
      required: ["domain", "status", "score", "failedCount", "warningCount"],
      properties: {
        domain: str("The mail domain checked."),
        status: { type: "string", enum: [...deliverabilityStatuses], description: "Overall deliverability status: pass, warn, or fail." },
        score: { type: "integer", description: "Computed deliverability score from 0 to 100." },
        failedCount: { type: "integer", description: "Number of checks that failed." },
        warningCount: { type: "integer", description: "Number of checks that produced warnings." },
      },
    },
  },
  {
    type: "mail.deliverability.tested",
    version: 1,
    description: "An administrator executed an outbound diagnostic test send for mail deliverability verification.",
    data: {
      type: "object",
      required: ["domain", "from", "to", "route", "ok"],
      properties: {
        domain: str("The sending domain tested."),
        from: str("The diagnostic sender email address."),
        to: str("The diagnostic recipient email address."),
        route: { type: "string", enum: ["stalwart", "gateway"], description: "Outbound delivery path used for the test send." },
        ok: { type: "boolean", description: "Whether the mail server or gateway accepted the diagnostic message." },
      },
    },
  },
];
