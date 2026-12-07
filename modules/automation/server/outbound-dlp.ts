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
const MAX_SCAN_TOTAL_CHARS = 200_000;
const MAX_SANITIZE_DEPTH = 6;
const MAX_ARG_STRING_LEN = 1_000;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MONEY_RE = /(?:[$€£¥]|(?:USD|EUR|GBP|CNY|RMB|JPY)\s?)\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:USD|EUR|GBP|CNY|RMB|JPY)\b/gi;
const GOV_OR_CARD_ID_RE = /\b\d{3}-\d{2}-\d{4}\b|\b\d{17}[\dXx]\b|\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/g;

function collectStrings(value: unknown, out: string[], state: { chars: number; seen: Set<object> }, depth = 0): void {
  if (value == null) return;
  if (depth > MAX_SCAN_DEPTH) {
    throw new WorkspaceError("invalid_input", "Outbound connection arguments exceed the maximum nesting depth allowed for DLP inspection.", {
      detail: { reason: "dlp_scan_depth_exceeded", maxDepth: MAX_SCAN_DEPTH },
    });
  }
  const pushString = (text: string) => {
    if (!text.trim()) return;
    if (out.length >= MAX_SCAN_STRINGS) {
      throw new WorkspaceError("invalid_input", "Outbound connection arguments exceed the maximum number of inspectable fields allowed for DLP inspection.", {
        detail: { reason: "dlp_scan_budget_exceeded", maxStrings: MAX_SCAN_STRINGS },
      });
    }
    state.chars += text.length;
    if (state.chars > MAX_SCAN_TOTAL_CHARS) {
      throw new WorkspaceError("invalid_input", "Outbound connection arguments exceed the maximum payload size allowed for DLP inspection.", {
        detail: { reason: "dlp_scan_size_exceeded", maxChars: MAX_SCAN_TOTAL_CHARS },
      });
    }
    out.push(text);
  };
  if (typeof value === "string") {
    pushString(value);
    return;
  }
  if (typeof value !== "object") return;
  if (state.seen.has(value)) return;
  state.seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, state, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    pushString(key);
    collectStrings(entry, out, state, depth + 1);
  }
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return value.length > MAX_ARG_STRING_LEN ? `${value.slice(0, MAX_ARG_STRING_LEN)}...` : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (depth >= MAX_SANITIZE_DEPTH) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    return sanitizeSentArguments(value as Record<string, unknown>, depth + 1);
  }
  return String(value);
}

/** Returns a bounded, JSON-safe snapshot of arguments for V.4 citations and audit logs. */
export function sanitizeSentArguments(args: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth >= MAX_SANITIZE_DEPTH) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const safeKey = key.length > MAX_ARG_STRING_LEN ? `${key.slice(0, MAX_ARG_STRING_LEN)}...` : key;
    out[safeKey] = sanitizeValue(value, depth);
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

const CJK_RUN_RE = /[\u3400-\u9FFF]{6,}/g;
const MAX_LABELED_FRAGMENTS = 256;

/** Splits labeled text into searchable clauses, phrases, and distinctive tokens so even partial leaks are caught. */
function labeledFragments(snippets: readonly string[]): string[] {
  const fragments = new Set<string>();
  const add = (frag: string) => {
    if (fragments.size < MAX_LABELED_FRAGMENTS && frag) fragments.add(frag);
  };
  for (const snippet of snippets) {
    if (fragments.size >= MAX_LABELED_FRAGMENTS) break;
    const clean = normalizeForMatch(snippet);
    if (!clean) continue;
    if (clean.length >= 6) add(clean);
    for (const part of clean.split(/[\n.!?;:,()[\]{}]+/)) {
      const trimmed = part.trim();
      if (trimmed.length >= 8) add(trimmed);
      const words = trimmed.split(/\s+/).filter(Boolean);
      for (const word of words) {
        // Distinctive identifiers/codes (e.g. APOLLO-9912-SECRET) or long CJK phrases.
        if (word.length >= 12) add(word);
      }
      for (let i = 0; i + 2 < words.length && fragments.size < MAX_LABELED_FRAGMENTS; i += 1) {
        const tri = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
        if (tri.length >= 14) add(tri);
      }
      for (let i = 0; i + 1 < words.length && fragments.size < MAX_LABELED_FRAGMENTS; i += 1) {
        const bi = `${words[i]} ${words[i + 1]}`;
        if (bi.length >= 14) add(bi);
      }
      CJK_RUN_RE.lastIndex = 0;
      for (const match of trimmed.matchAll(CJK_RUN_RE)) {
        const run = match[0];
        for (let i = 0; i + 6 <= run.length && fragments.size < MAX_LABELED_FRAGMENTS; i += 2) {
          add(run.slice(i, i + 6));
        }
      }
    }
  }
  return [...fragments];
}

export interface OutboundDlpCheckInput {
  workspace: string;
  connectionName: string;
  args: Record<string, unknown>;
  policyMode: OutboundWorkspaceContentMode;
  dlp?: OutsideDlpContext;
  fileLabels?: Pick<FileLabelsPort, "fileLabels">;
}

/**
 * Splits a list of Drive file IDs into unlabeled files (safe to consider under `outboundWorkspaceContent`)
 * and labeled files (carrying any BP30 sensitivity label — strictly excluded from outside calls).
 * Fails closed if the sensitivity label lookup errors.
 */
export async function partitionLabeledFiles(
  workspace: string,
  fileIds: readonly string[],
  fileLabels?: Pick<FileLabelsPort, "fileLabels">,
): Promise<{ unlabeledIds: string[]; labeled: { fileId: string; labels: string[] }[] }> {
  if (!fileIds.length || !fileLabels?.fileLabels) {
    return { unlabeledIds: [...fileIds], labeled: [] };
  }
  const unlabeledIds: string[] = [];
  const labeled: { fileId: string; labels: string[] }[] = [];
  for (const fileId of fileIds) {
    let attached: Awaited<ReturnType<NonNullable<FileLabelsPort["fileLabels"]>>>;
    try {
      attached = await fileLabels.fileLabels(workspace, fileId);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(
        "unavailable",
        "Unable to verify sensitivity labels for workspace file; outbound call blocked.",
        { detail: { reason: "sensitivity_label_check_failed", fileId } },
      );
    }
    const names = attached.map((entry) => entry.labelName || entry.labelId).filter(Boolean);
    if (names.length > 0) labeled.push({ fileId, labels: names });
    else unlabeledIds.push(fileId);
  }
  return { unlabeledIds, labeled };
}

/**
 * Enforces all V.4 outbound DLP rules before sending arguments to an outside HTTP or MCP connection.
 * Throws `WorkspaceError("forbidden" | "invalid_input" | "unavailable")` on any violation and returns
 * the bounded `sentArguments` snapshot.
 */
export async function enforceOutboundDlp(input: OutboundDlpCheckInput): Promise<Record<string, unknown>> {
  // Scan the raw arguments BEFORE sanitization so truncation/depth caps can never hide sensitive payloads.
  const argStrings: string[] = [];
  collectStrings(input.args, argStrings, { chars: 0, seen: new Set<object>() });
  const sentArguments = sanitizeSentArguments(input.args);
  const combinedArgs = normalizeForMatch(argStrings.join("\n"));
  const dlp = input.dlp;
  const normalizedPrompt = normalizeForMatch(dlp?.userPrompt ?? "");

  // 1. BP30 Sensitivity Labels: labeled content NEVER enters outbound arguments regardless of connection policy.
  const activeLabels = new Set<string>((dlp?.sourceLabels ?? []).map((label) => label.trim()).filter(Boolean));
  if (dlp?.sourceFileIds?.length && input.fileLabels?.fileLabels) {
    const { labeled } = await partitionLabeledFiles(input.workspace, dlp.sourceFileIds, input.fileLabels);
    for (const item of labeled) {
      for (const label of item.labels) activeLabels.add(label);
    }
  }
  if (activeLabels.size > 0 && combinedArgs) {
    // Any BP30-labeled source file or explicit source label blocks outbound arguments unconditionally
    // (never bypassed by unrelated `labeledContentSnippets`).
    const labelList = [...activeLabels];
    throw new WorkspaceError(
      "forbidden",
      `Content carrying a sensitivity label (${labelList.join(", ")}) cannot be sent to outside connection ${input.connectionName}.`,
      { detail: { reason: "sensitivity_label", labels: labelList } },
    );
  }
  const snippets = dlp?.labeledContentSnippets ?? [];
  if (snippets.length && combinedArgs) {
    for (const fragment of labeledFragments(snippets)) {
      if (combinedArgs.includes(fragment)) {
        throw new WorkspaceError(
          "forbidden",
          `Content carrying a sensitivity label cannot be sent to outside connection ${input.connectionName}.`,
          { detail: { reason: "sensitivity_label", labels: [] } },
        );
      }
    }
  }

  // 2. Typed sensitive values: emails, Money amounts, and gov/card identifiers may enter outbound arguments ONLY
  //    when explicitly typed by the user in `userPrompt` (missing prompt fails closed as `""`).
  if (combinedArgs) {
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
