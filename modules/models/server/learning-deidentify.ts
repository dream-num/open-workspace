import type { DeidentificationRules, LearningSamplePayload, TrlMessage } from "@open-workspace/core/learning";

/*
 * Ontology-type de-identification for BP54 learning datasets (D.2, D.3).
 *
 * Replaces typed entities (`Identifier`, `Money`, `Person`, plus optional custom `org.*` tags)
 * with deterministic per-sample typed placeholders (`[ID_1]`, `[MONEY_1]`, `[PERSON_1]`) so
 * conversational coherence is preserved while raw PII never enters a dataset sample or export.
 * Only placeholder type counts are returned — the raw value map is discarded immediately.
 */

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PREFIXED_ID_RE = /\b(?:SSN|EIN|TIN|ID|EMP|TAX|INV|ACCT|ACC|PASSPORT|CUST|CONTRACT)[-#:\s]?[A-Z0-9]{2,}(?:-[A-Z0-9]{2,})*\b/g;
const CODE_ID_RE = /\b[A-Z]{2,4}-\d{4,}(?:-[A-Z0-9]+)?\b/g;
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\b\d{3})[\s.-]\d{3,4}[\s.-]\d{4}\b/g;

const MONEY_PREFIX_RE = /(?:[$€£¥₹\uFFE5]|(?:USD|EUR|GBP|CNY|RMB|JPY|CAD|AUD)\s?)\s?\d[\d,]*(?:\.\d{1,2})?(?:\s?(?:k|K|M|B|million|billion|thousand))?(?![A-Za-z0-9_])/g;
const MONEY_SUFFIX_RE = /(?<![A-Za-z0-9_])\d[\d,]*(?:\.\d{1,2})?\s?(?:(?:USD|EUR|GBP|CNY|RMB|JPY|dollars?|euros?|yuan|pounds?)(?![A-Za-z0-9_])|\u5143)/gi;

const HONORIFIC_PERSON_RE = /\b(?:Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.)\s+\p{Lu}\p{Ll}+(?:\s+\p{Lu}\p{Ll}+)?\b/gu;
const CONTEXT_PERSON_RE = /\b(Dear|Hi|Hello|From|To|Signed|Approver|Author|Owner|Manager|Reviewer|Prepared by|Approved by|Contact)(:?\s+)(\p{Lu}\p{Ll}{1,24}\s+\p{Lu}\p{Ll}{1,24})(?![\p{L}\p{N}_])/gu;
const FULL_NAME_RE = /(?<![\p{L}\p{N}_])(\p{Lu}\p{Ll}{1,20})\s+(\p{Lu}\p{Ll}{1,20})(?![\p{L}\p{N}_])/gu;

const CJK_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

/** Keys inside `payload.metadata` carrying opaque identifiers or structural metadata rather than free text. */
const OPAQUE_METADATA_KEYS = new Set([
  "captureId", "resourceId", "sourceResourceId", "sourceResourceType", "resourceType",
  "templateId", "id", "userId", "departmentId", "capabilityIds", "objectTypes", "kind", "outcome",
]);

/** Common two-word capitalized phrases, product terms and ontology types that are NOT person names. */
const NON_PERSON_WORDS = new Set([
  "Open", "Workspace", "Google", "Microsoft", "Sales", "Engineering", "Finance", "Legal", "Marketing",
  "Human", "Resources", "Annual", "Quarterly", "Monthly", "Weekly", "Daily", "Project", "Contract",
  "Document", "Spreadsheet", "Presentation", "Action", "Item", "Meeting", "Minutes", "Shared", "Drive",
  "Team", "Department", "Organization", "Company", "Policy", "Review", "Approval", "Budget", "Report",
  "Summary", "Status", "Update", "Draft", "Final", "Version", "Release", "Dataset", "Model", "Prompt",
  "System", "Assistant", "User", "Tool", "Call", "Result", "North", "South", "East", "West", "United",
  "States", "New", "York", "San", "Francisco", "Los", "Angeles", "Please", "Thank", "Best", "Regards",
  "Kind", "Hello", "Dear", "Subject", "Date", "Time", "Total", "Amount", "Invoice", "Order", "Purchase",
  "Expense", "Claim", "Service", "Account", "Knowledge", "Graph", "Ontology", "Topic", "Decision",
  "Message", "Conversation", "Calendar", "Event", "Mail", "Chat", "Meet", "Sites", "Flows", "Copilot",
  "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
]);

export interface DeidentificationContext {
  rules: DeidentificationRules;
  /** Known workspace member names/emails from directory to guarantee deterministic [PERSON_N] / [ID_N] replacement. */
  knownPeople?: readonly { name?: string; email?: string }[];
  /** Active ontology entity type names (e.g. core + module + org.*). */
  ontologyTypes?: readonly string[];
}

export interface DeidentificationResult<T> {
  value: T;
  placeholders: Record<string, number>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

class SampleReplacer {
  private readonly rules: DeidentificationRules;
  private readonly knownNames: string[];
  private readonly knownEmails: string[];
  private readonly ontologyWords: Set<string>;
  private readonly customKeyMap: Map<string, { category: string; prefix: string }>;
  private readonly maps = new Map<string, Map<string, string>>();
  private readonly counts = new Map<string, number>();

  constructor(context: DeidentificationContext) {
    this.rules = context.rules;
    const names = new Set<string>();
    const emails = new Set<string>();
    for (const person of context.knownPeople ?? []) {
      const name = person.name?.trim();
      if (name && name.length >= 2) names.add(name);
      const email = person.email?.trim();
      if (email) emails.add(email);
    }
    // Longest names first so "Alice Johnson" replaces before "Alice".
    this.knownNames = [...names].sort((a, b) => b.length - a.length);
    this.knownEmails = [...emails].sort((a, b) => b.length - a.length);
    this.ontologyWords = new Set((context.ontologyTypes ?? []).flatMap((t) => t.replace(/^org\./, "").split(/(?=[A-Z])/)));
    this.customKeyMap = new Map();
    for (const custom of context.rules.customTypes ?? []) {
      const short = custom.replace(/^org\./, "");
      if (!short) continue;
      const prefix = short.toUpperCase().replace(/[^A-Z0-9]/g, "_");
      this.customKeyMap.set(custom.toLowerCase(), { category: custom, prefix });
      this.customKeyMap.set(short.toLowerCase(), { category: custom, prefix });
    }
  }

  private token(category: string, prefix: string, raw: string): string {
    const normalized = raw.trim().toLowerCase();
    let table = this.maps.get(category);
    if (!table) {
      table = new Map<string, string>();
      this.maps.set(category, table);
    }
    const existing = table.get(normalized);
    if (existing) return existing;
    const index = table.size + 1;
    const placeholder = `[${prefix}_${index}]`;
    table.set(normalized, placeholder);
    this.counts.set(category, index);
    return placeholder;
  }

  private isLikelyPersonPair(first: string, second: string): boolean {
    if (NON_PERSON_WORDS.has(first) || NON_PERSON_WORDS.has(second)) return false;
    if (this.ontologyWords.has(first) || this.ontologyWords.has(second)) return false;
    return true;
  }

  text(input: string): string {
    if (!input) return input;
    let out = input;

    // 1. Identifiers (emails, SSNs, prefixed IDs, account/invoice codes, phone numbers)
    if (this.rules.replaceIdentifier) {
      for (const email of this.knownEmails) {
        const re = new RegExp(escapeRegExp(email), "gi");
        out = out.replace(re, (m) => this.token("Identifier", "ID", m));
      }
      out = out.replace(EMAIL_RE, (m) => this.token("Identifier", "ID", m));
      out = out.replace(SSN_RE, (m) => this.token("Identifier", "ID", m));
      out = out.replace(PREFIXED_ID_RE, (m) => this.token("Identifier", "ID", m));
      out = out.replace(CODE_ID_RE, (m) => this.token("Identifier", "ID", m));
      out = out.replace(PHONE_RE, (m) => this.token("Identifier", "ID", m));
    }

    // 2. Money / currency amounts (including fullwidth yen and Chinese yuan)
    if (this.rules.replaceMoney) {
      out = out.replace(MONEY_PREFIX_RE, (m) => this.token("Money", "MONEY", m));
      out = out.replace(MONEY_SUFFIX_RE, (m) => this.token("Money", "MONEY", m));
    }

    // 3. Optional custom ontology types tagged as `<Type>: <Value>` (e.g. `org.Customer: Acme Corp`)
    // Run before generic full-name matching so tagged organization entities receive their own placeholder.
    for (const custom of this.rules.customTypes ?? []) {
      const short = custom.replace(/^org\./, "");
      if (!short) continue;
      const prefix = short.toUpperCase().replace(/[^A-Z0-9]/g, "_");
      const tagged = new RegExp(`(\\b(?:${escapeRegExp(custom)}|${escapeRegExp(short)})\\s*:\\s*)([^\\n,.;"\\}\\]]{2,60})`, "g");
      out = out.replace(tagged, (match, lead: string, val: string) => {
        const trimmed = val.trim();
        if (!trimmed || /^\[[A-Z0-9_]+\]$/.test(trimmed)) return match;
        return `${lead}${this.token(custom, prefix, trimmed)}`;
      });
    }

    // 4. People (known directory names with Unicode-aware boundaries, then honorifics, contextual mentions, and full names)
    if (this.rules.replacePerson) {
      for (const name of this.knownNames) {
        if (!name.includes(" ") && NON_PERSON_WORDS.has(name)) continue;
        const re = CJK_SCRIPT_RE.test(name)
          ? new RegExp(escapeRegExp(name), "gu")
          : new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "giu");
        out = out.replace(re, (m) => this.token("Person", "PERSON", m));
      }
      out = out.replace(HONORIFIC_PERSON_RE, (m) => this.token("Person", "PERSON", m));
      out = out.replace(CONTEXT_PERSON_RE, (_full, lead: string, sep: string, name: string) =>
        `${lead}${sep}${this.token("Person", "PERSON", name)}`);
      out = out.replace(FULL_NAME_RE, (full, first: string, second: string) =>
        this.isLikelyPersonPair(first, second) ? this.token("Person", "PERSON", full) : full);
    }

    return out;
  }

  /** Recursively de-identifies JSON values while preserving valid JSON syntax and masking custom-type keyed values. */
  private deidentifyJsonValue(value: unknown, preserveOpaqueIds: boolean, parentKey?: string): unknown {
    if (typeof value === "string") {
      if (parentKey) {
        const custom = this.customKeyMap.get(parentKey.toLowerCase());
        if (custom && value.trim() && !/^\[[A-Z0-9_]+\]$/.test(value.trim())) {
          return this.token(custom.category, custom.prefix, value);
        }
        if (preserveOpaqueIds && OPAQUE_METADATA_KEYS.has(parentKey)) return value;
      }
      return this.text(value);
    }
    if (Array.isArray(value)) {
      if (preserveOpaqueIds && parentKey && OPAQUE_METADATA_KEYS.has(parentKey)) return value;
      return value.map((item) => this.deidentifyJsonValue(item, preserveOpaqueIds));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.deidentifyJsonValue(v, preserveOpaqueIds, k);
      }
      return out;
    }
    return value;
  }

  toolArguments(raw: string): string {
    if (!raw) return raw;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return JSON.stringify(this.deidentifyJsonValue(parsed, false));
    } catch {
      return this.text(raw);
    }
  }

  metadata(meta: Record<string, unknown>): Record<string, unknown> {
    return this.deidentifyJsonValue(meta, true) as Record<string, unknown>;
  }

  message(msg: TrlMessage): TrlMessage {
    return {
      role: msg.role,
      content: this.text(msg.content),
      ...(msg.tool_calls
        ? {
            tool_calls: msg.tool_calls.map((call) => ({
              id: call.id,
              type: call.type,
              function: {
                name: call.function.name,
                arguments: this.toolArguments(call.function.arguments),
              },
            })),
          }
        : {}),
      ...(msg.tool_call_id !== undefined ? { tool_call_id: msg.tool_call_id } : {}),
      ...(msg.name !== undefined ? { name: msg.name } : {}),
    };
  }

  summary(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [category, count] of [...this.counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      out[category] = count;
    }
    return out;
  }
}

export function deidentifyText(text: string, context: DeidentificationContext): DeidentificationResult<string> {
  const replacer = new SampleReplacer(context);
  return { value: replacer.text(text), placeholders: replacer.summary() };
}

export function deidentifySamplePayload(payload: LearningSamplePayload, context: DeidentificationContext): DeidentificationResult<LearningSamplePayload> {
  const replacer = new SampleReplacer(context);
  if (payload.format === "trl_dpo") {
    return {
      value: {
        format: "trl_dpo",
        prompt: payload.prompt.map((m) => replacer.message(m)),
        chosen: payload.chosen.map((m) => replacer.message(m)),
        rejected: payload.rejected.map((m) => replacer.message(m)),
        ...(payload.metadata ? { metadata: replacer.metadata(payload.metadata) } : {}),
      },
      placeholders: replacer.summary(),
    };
  }
  return {
    value: {
      format: "trl_sft",
      messages: payload.messages.map((m) => replacer.message(m)),
      ...(payload.expected !== undefined ? { expected: replacer.text(payload.expected) } : {}),
      ...(payload.metadata ? { metadata: replacer.metadata(payload.metadata) } : {}),
    },
    placeholders: replacer.summary(),
  };
}
