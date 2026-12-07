import { WorkspaceError } from "@open-workspace/core/errors";
import type { OutboundWorkspaceContentMode } from "@open-workspace/core/outside-connections";
import type { FileLabelsPort } from "@open-workspace/server-core/data-sync";
import type { OutsideDlpContext } from "@open-workspace/server-core/outside-connections";

/*
 * Outbound DLP & Argument Transparency for outside connections (Requirement V.4; ADR 0080).
 *
 * Enforced on the server before EVERY outbound call (HTTP and MCP alike):
 *  1. Content carrying ANY BP30 sensitivity label NEVER enters outbound arguments, regardless of per-connection settings.
 *  2. Typed sensitive values (emails, Money amounts, government/payment identifiers) may enter outbound arguments ONLY
 *     when explicitly typed by the user in `userPrompt`.
 *  3. Per-connection `outboundWorkspaceContent` (`none` | `titles` | `excerpts`) controls whether unlabeled workspace
 *     titles or excerpts may enter outbound arguments (`none` is the default for search presets).
 *  4. Returns a sanitized, bounded `sentArguments` snapshot recorded in citations and audit logs.
 */

const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_STRINGS = 256;
const MAX_ARG_STRING_LEN = 1_000;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MONEY_RE = /(?:[$€£¥]|(?:USD|EUR|GBP|CNY|RMB|JPY)\s?)\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:USD|EUR|GBP|CNY|RMB|JPY)\b/gi;
const GOV_OR_CARD_ID_RE = /\b\d{3}-\d{2}-\d{4}\b|\b\d{17}[\dXx]\b|\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/g;

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_STRINGS || value == null) return;
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= MAX_SCAN_STRINGS) break;
      collectStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      if (out.length >= MAX_SCAN_STRINGS) break;
      collectStrings(entry, out, depth + 1);
    }
  }
}

/** Returns a bounded, JSON-safe snapshot of arguments for V.4 citations and audit logs. */
export function sanitizeSentArguments(args: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 6) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      out[key] = value.length > MAX_ARG_STRING_LEN ? `${value.slice(0, MAX_ARG_STRING_LEN)}...` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 50).map((item) =>
        typeof item === "string"
          ? (item.length > MAX_ARG_STRING_LEN ? `${item.slice(0, MAX_ARG_STRING_LEN)}...` : item)
          : item && typeof item === "object" && !Array.isArray(item)
            ? sanitizeSentArguments(item as Record<string, unknown>, depth + 1)
            : item,
      );
    } else if (typeof value === "object") {
      out[key] = sanitizeSentArguments(value as Record<string, unknown>, depth + 1);
    }
  }
  return out;
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function extractTypedSensitiveValues(text: string): { kind: string; value: string }[] {
  const found: { kind: string; value: string }[] = [];
  const patterns: [string, RegExp][] = [
    ["email", EMAIL_RE],
    ["money", MONEY_RE],
    ["identifier", GOV_OR_CARD_ID_RE],
  ];
  for (const [kind, re] of patterns) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const value = match[0].trim();
      if (value) found.push({ kind, value });
    }
  }
  return found;
}

/** Splits labeled text into searchable fragments so even partial leaks of a labeled document are caught. */
function labeledFragments(snippets: readonly string[]): string[] {
  const fragments: string[] = [];
  for (const snippet of snippets) {
    const clean = normalizeForMatch(snippet);
    if (!clean) continue;
    if (clean.length >= 6) fragments.push(clean);
    for (const part of clean.split(/[\n.!?;:]+/)) {
      const trimmed = part.trim();
      if (trimmed.length >= 10) fragments.push(trimmed);
    }
  }
  return [...new Set(fragments)];
}

export interface OutboundDlpCheckInput {
  workspace: string;
  connectionName: string;
  args: Record<string, unknown>;
  policyMode: OutboundWorkspaceContentMode;
  dlp?: OutsideDlpContext;
  fileLabels?: FileLabelsPort;
}

/**
 * Splits a list of Drive file IDs into unlabeled files (safe to consider under `outboundWorkspaceContent`)
 * and labeled files (carrying any BP30 sensitivity label — strictly excluded from outside calls).
 */
export async function partitionLabeledFiles(
  workspace: string,
  fileIds: readonly string[],
  fileLabels?: FileLabelsPort,
): Promise<{ unlabeledIds: string[]; labeled: { fileId: string; labels: string[] }[] }> {
  if (!fileIds.length || !fileLabels?.fileLabels) {
    return { unlabeledIds: [...fileIds], labeled: [] };
  }
  const unlabeledIds: string[] = [];
  const labeled: { fileId: string; labels: string[] }[] = [];
  for (const fileId of fileIds) {
    const attached = await fileLabels.fileLabels(workspace, fileId).catch(() => []);
    const names = attached.map((entry) => entry.labelName || entry.labelId).filter(Boolean);
    if (names.length > 0) labeled.push({ fileId, labels: names });
    else unlabeledIds.push(fileId);
  }
  return { unlabeledIds, labeled };
}

/**
 * Enforces all V.4 outbound DLP rules before sending arguments to an outside HTTP or MCP connection.
 * Throws `WorkspaceError("forbidden")` on any violation and returns the bounded `sentArguments` snapshot.
 */
export async function enforceOutboundDlp(input: OutboundDlpCheckInput): Promise<Record<string, unknown>> {
  const sentArguments = sanitizeSentArguments(input.args);
  const argStrings: string[] = [];
  collectStrings(sentArguments, argStrings);
  const combinedArgs = normalizeForMatch(argStrings.join("\n"));
  const dlp = input.dlp;
  const normalizedPrompt = dlp?.userPrompt !== undefined ? normalizeForMatch(dlp.userPrompt) : undefined;

  // 1. BP30 Sensitivity Labels: labeled content NEVER enters outbound arguments regardless of connection policy.
  const activeLabels = new Set<string>((dlp?.sourceLabels ?? []).map((label) => label.trim()).filter(Boolean));
  if (dlp?.sourceFileIds?.length && input.fileLabels?.fileLabels) {
    const { labeled } = await partitionLabeledFiles(input.workspace, dlp.sourceFileIds, input.fileLabels);
    for (const item of labeled) {
      for (const label of item.labels) activeLabels.add(label);
    }
  }
  const snippets = dlp?.labeledContentSnippets ?? [];
  if (snippets.length && combinedArgs) {
    for (const fragment of labeledFragments(snippets)) {
      if (combinedArgs.includes(fragment)) {
        const labelText = activeLabels.size ? ` (${[...activeLabels].join(", ")})` : "";
        throw new WorkspaceError(
          "forbidden",
          `Content carrying a sensitivity label${labelText} cannot be sent to outside connection ${input.connectionName}.`,
          { detail: { reason: "sensitivity_label", labels: [...activeLabels] } },
        );
      }
    }
  }
  if (activeLabels.size > 0 && !snippets.length && combinedArgs) {
    // Caller flagged that the payload originated from labeled source material without stripping labeled snippets.
    const labelList = [...activeLabels];
    throw new WorkspaceError(
      "forbidden",
      `Content carrying a sensitivity label (${labelList.join(", ")}) cannot be sent to outside connection ${input.connectionName}.`,
      { detail: { reason: "sensitivity_label", labels: labelList } },
    );
  }

  // 2. Typed sensitive values: emails, Money amounts, and gov/card identifiers may enter outbound arguments ONLY
  //    when explicitly typed by the user in `userPrompt`.
  if (normalizedPrompt !== undefined && combinedArgs) {
    for (const argText of argStrings) {
      for (const item of extractTypedSensitiveValues(argText)) {
        const needle = normalizeForMatch(item.value);
        if (needle && !normalizedPrompt.includes(needle)) {
          throw new WorkspaceError(
            "forbidden",
            `Typed sensitive ${item.kind} values not explicitly typed by the user cannot be sent to outside connection ${input.connectionName}.`,
            { detail: { reason: "typed_sensitive_value", kind: item.kind } },
          );
        }
      }
    }
  }

  // 3. Per-connection `outboundWorkspaceContent` policy (`none` | `titles` | `excerpts`).
  if (combinedArgs) {
    const titles = (dlp?.workspaceTitles ?? []).map(normalizeForMatch).filter((t) => t.length >= 4);
    const excerpts = (dlp?.workspaceExcerpts ?? []).map(normalizeForMatch).filter((e) => e.length >= 8);
    if (input.policyMode === "none") {
      for (const candidate of [...titles, ...excerpts]) {
        if (combinedArgs.includes(candidate) && (!normalizedPrompt || !normalizedPrompt.includes(candidate))) {
          throw new WorkspaceError(
            "forbidden",
            `Workspace content cannot be sent to outside connection ${input.connectionName} (outboundWorkspaceContent is set to none).`,
            { detail: { reason: "outbound_workspace_content", policyMode: "none" } },
          );
        }
      }
    } else if (input.policyMode === "titles") {
      for (const excerpt of excerpts) {
        if (combinedArgs.includes(excerpt) && (!normalizedPrompt || !normalizedPrompt.includes(excerpt))) {
          throw new WorkspaceError(
            "forbidden",
            `Workspace document excerpts cannot be sent to outside connection ${input.connectionName} (outboundWorkspaceContent is set to titles).`,
            { detail: { reason: "outbound_workspace_content", policyMode: "titles" } },
          );
        }
      }
    }
  }

  return sentArguments;
}
