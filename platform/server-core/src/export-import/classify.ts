import { randomUUID } from "node:crypto";
import {
  emptyExportImportCounts,
  EXPORT_IMPORT_MAX_CONTACTS_PER_FILE,
  EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES,
  EXPORT_IMPORT_MAX_VCARD_BYTES,
  type ExportImportCounts,
  type ExportImportDetectedSource,
  type ExportImportItem,
  type ExportImportSource,
} from "@open-workspace/core/export-import";
import { createTimeService, type ITimeService } from "@open-workspace/intl/time";
import { looksLikeContactsTable, parseContactsTable, parseCsvRows } from "./contacts-table.ts";
import { parseIcsEvents } from "./ics.ts";
import { readXlsxRows } from "./xlsx.ts";

/*
 * Source auto-detection and dry-run bundle classifier for BP53 file-based export importers.
 *
 * Routes every entry of a Google Takeout, Feishu, DingTalk, or generic file/folder archive into Drive,
 * Calendar, or Contacts (or explicitly skips chat history, metadata sidecars, and executable/script files
 * with an exact human-readable reason).
 */

export interface BundleEntry {
  path: string;
  data: Buffer;
  mediaType?: string;
  hint?: "auto" | "contacts" | "calendar" | "drive";
}

export interface ClassifiedBundle {
  sourceDetected: ExportImportDetectedSource;
  items: ExportImportItem[];
  /** Map from ExportImportItem.id -> raw file bytes for `will_import` items only. */
  payloads: Map<string, Buffer>;
  counts: ExportImportCounts;
  warnings: string[];
}

export const CHAT_HISTORY_SKIP_REASON = "Chat history is not imported.";
export const SIDECAR_SKIP_REASON = "Export metadata sidecar file skipped.";
export const EXECUTABLE_SKIP_REASON = "Executable and script files are not imported for security.";

const DISALLOWED_EXTENSIONS = new Set([
  "exe", "dll", "bat", "cmd", "sh", "bash", "zsh", "ps1", "vbs", "vbe",
  "msi", "msp", "app", "dmg", "pkg", "scr", "com", "pif", "jar", "hta",
  "lnk", "reg", "js", "mjs", "cjs", "wsf", "wsh", "cpl",
]);

const OFFICE_CONVERSION_MAP: Readonly<Record<string, "doc" | "sheet" | "slide">> = {
  docx: "doc",
  doc: "doc",
  xlsx: "sheet",
  xls: "sheet",
  pptx: "slide",
  ppt: "slide",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  pdf: "application/pdf",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  rtf: "application/rtf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ics: "text/calendar",
  vcf: "text/vcard",
  vcard: "text/vcard",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};

export function extensionOf(path: string): string {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function inferMediaType(path: string, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const ext = extensionOf(path);
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function officeKindForExtension(ext: string): "doc" | "sheet" | "slide" | undefined {
  return OFFICE_CONVERSION_MAP[ext];
}

export function defaultDestinationFolderName(source: ExportImportDetectedSource): string {
  if (source === "google_takeout") return "Google Takeout Import";
  if (source === "feishu") return "Feishu Import";
  if (source === "dingtalk") return "DingTalk Import";
  return "Imported Files";
}

/** Auto-detects the export source from archive filename and entry paths when `requested === "auto"`. */
export function detectImportSource(
  entries: readonly BundleEntry[],
  archiveName: string,
  requested: ExportImportSource = "auto",
): ExportImportDetectedSource {
  if (requested !== "auto") return requested;
  const lowerName = archiveName.toLowerCase();
  const lowerPaths = entries.map((e) => e.path.toLowerCase());

  // Google Takeout signatures: `Takeout/...` folder structure or archive name.
  if (
    lowerPaths.some((p) =>
      p.startsWith("takeout/")
      || p.includes("/takeout/drive/")
      || p.includes("/takeout/calendar/")
      || p.includes("/takeout/contacts/")
      || p.includes("/takeout/google chat/"),
    )
    || lowerName.includes("takeout")
  ) {
    return "google_takeout";
  }

  // Feishu / Lark signatures.
  if (
    lowerPaths.some((p) =>
      p.startsWith("feishu/")
      || p.startsWith("lark/")
      || p.includes("/feishu/")
      || p.includes("/lark/")
      || p.includes("\u98de\u4e66") // 飞书
      || p.includes("\u4e91\u6587\u6863"), // 云文档
    )
    || lowerName.includes("feishu")
    || lowerName.includes("lark")
    || lowerName.includes("\u98de\u4e66")
  ) {
    return "feishu";
  }

  // DingTalk signatures.
  if (
    lowerPaths.some((p) =>
      p.startsWith("dingtalk/")
      || p.startsWith("dingding/")
      || p.includes("/dingtalk/")
      || p.includes("\u9489\u9489") // 钉钉
      || p.includes("\u9489\u76d8"), // 钉盘
    )
    || lowerName.includes("dingtalk")
    || lowerName.includes("dingding")
    || lowerName.includes("\u9489\u9489")
  ) {
    return "dingtalk";
  }

  return "files";
}

/** Returns true when a path represents chat / messaging history that must NEVER be imported. */
export function isChatHistoryPath(path: string): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const base = segments[segments.length - 1] ?? "";

  // Explicit Takeout & Feishu & DingTalk chat folders.
  for (const seg of segments.slice(0, -1)) {
    if (
      seg === "google chat"
      || seg === "chat"
      || seg === "chats"
      || seg === "hangouts"
      || seg === "messages"
      || seg === "im"
      || seg === "chat_history"
      || seg === "chathistory"
      || seg.includes("\u804a\u5929\u8bb0\u5f55") // 聊天记录
      || seg.includes("\u6d88\u606f\u8bb0\u5f55") // 消息记录
      || seg.includes("\u4f1a\u8bdd\u8bb0\u5f55") // 会话记录
      || seg === "\u804a\u5929" // 聊天
      || seg === "\u4f1a\u8bdd" // 会话
    ) {
      return true;
    }
  }

  // Chat history filenames (e.g. `messages.json`, `team-chat.json`, `chat_history.html`, `hangouts.csv`, `聊天记录.json`).
  const hasChatTextExt = base.endsWith(".json")
    || base.endsWith(".html")
    || base.endsWith(".htm")
    || base.endsWith(".csv")
    || base.endsWith(".txt");
  if (
    base.includes("\u804a\u5929\u8bb0\u5f55") // 聊天记录
    || base.includes("\u6d88\u606f\u8bb0\u5f55") // 消息记录
    || base.includes("\u4f1a\u8bdd\u8bb0\u5f55") // 会话记录
    || (base.endsWith(".json") && (base.includes("chat") || base === "messages.json" || base.includes("message_history") || base.includes("conversation")))
    || (hasChatTextExt && (base.includes("chat_history") || base.includes("chathistory") || base.includes("hangouts")))
  ) {
    return true;
  }

  return false;
}

/** Returns true when a file is a Takeout metadata sidecar or archive browser helper page. */
function isMetadataSidecar(
  path: string,
  source: ExportImportDetectedSource,
  allPaths: ReadonlySet<string>,
): boolean {
  const lower = path.toLowerCase();
  const base = lower.split("/").pop() ?? "";
  if (source === "google_takeout") {
    if (lower === "takeout/archive_browser.html" || base === "archive_browser.html") return true;
    if (lower.endsWith(".metadata.json") || base === "metadata.json") return true;
    if (lower.endsWith(".json")) {
      // Google Takeout writes `<file>.<ext>.json` next to `<file>.<ext>` in Drive.
      const withoutJson = path.slice(0, -5);
      if (allPaths.has(withoutJson)) return true;
      const stemBase = withoutJson.split("/").pop() ?? "";
      if (lower.includes("/drive/") && stemBase.includes(".")) return true;
    }
  }
  return false;
}

/** Returns true when the path or filename explicitly signals a Contacts / Address Book export. */
function isContactsPath(path: string): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const base = segments[segments.length - 1] ?? "";
  for (const seg of segments.slice(0, -1)) {
    if (
      seg === "contacts"
      || seg === "address-book"
      || seg === "address_book"
      || seg === "addressbook"
      || seg.includes("\u901a\u8baf\u5f55") // 通讯录
      || seg.includes("\u8054\u7cfb\u4eba") // 联系人
    ) {
      return true;
    }
  }
  return (
    base.includes("contacts")
    || base.includes("addressbook")
    || base.includes("address_book")
    || base.includes("address-book")
    || base.includes("\u901a\u8baf\u5f55")
    || base.includes("\u8054\u7cfb\u4eba")
    || base.includes("\u82b1\u540d\u518c") // 花名册
  );
}

/** Strips outer source wrapper prefixes (e.g. `Takeout/Drive/`, `Feishu/Docs/`, `DingTalk/Drive/`) while preserving nested folders. */
export function normalizeDriveTargetPath(path: string, source: ExportImportDetectedSource): string {
  const segments = path.split("/");
  if (source === "google_takeout") {
    if (segments[0]?.toLowerCase() === "takeout") {
      if (segments[1]?.toLowerCase() === "drive" && segments.length > 2) {
        return segments.slice(2).join("/");
      }
      if (segments.length > 1) return segments.slice(1).join("/");
    }
  } else if (source === "feishu") {
    const first = segments[0]?.toLowerCase() ?? "";
    if ((first === "feishu" || first === "lark" || first === "\u98de\u4e66") && segments.length > 1) {
      const second = segments[1]?.toLowerCase() ?? "";
      if ((second === "drive" || second === "docs" || second === "documents" || second === "\u4e91\u6587\u6863" || second === "\u6587\u6863") && segments.length > 2) {
        return segments.slice(2).join("/");
      }
      return segments.slice(1).join("/");
    }
  } else if (source === "dingtalk") {
    const first = segments[0]?.toLowerCase() ?? "";
    if ((first === "dingtalk" || first === "dingding" || first === "\u9489\u9489") && segments.length > 1) {
      const second = segments[1]?.toLowerCase() ?? "";
      if ((second === "drive" || second === "docs" || second === "documents" || second === "\u9489\u76d8" || second === "\u6587\u6863") && segments.length > 2) {
        return segments.slice(2).join("/");
      }
      return segments.slice(1).join("/");
    }
  }
  return path;
}

/** Counts vCard blocks in linear time for dry-run preview estimation. */
function countVCardEntries(text: string): { count: number; error?: string } {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = clean.split("\n");
  let inside = false;
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim().toUpperCase();
    if (!line) continue;
    if (line === "BEGIN:VCARD") {
      if (inside) return { count: 0, error: "Malformed vCard: nested BEGIN:VCARD without END:VCARD." };
      inside = true;
    } else if (line === "END:VCARD") {
      if (!inside) return { count: 0, error: "Malformed vCard: END:VCARD without matching BEGIN:VCARD." };
      inside = false;
      count++;
      if (count > EXPORT_IMPORT_MAX_CONTACTS_PER_FILE) {
        return { count: 0, error: `vCard file exceeds maximum limit of ${EXPORT_IMPORT_MAX_CONTACTS_PER_FILE} contacts.` };
      }
    }
  }
  if (inside) return { count: 0, error: "Malformed vCard: unclosed BEGIN:VCARD." };
  if (count === 0) return { count: 0, error: "vCard file contains no contacts." };
  return { count };
}

/**
 * Classifies an archive or file batch in dry-run mode (zero side effects) into a complete preview plan.
 */
export function classifyImportBundle(
  jobId: string,
  entries: readonly BundleEntry[],
  archiveName: string,
  requestedSource: ExportImportSource,
  options: {
    time?: ITimeService;
    convertOffice: boolean;
    destinationFolderLabel?: string;
    calendarLabel?: string;
    maxSingleFileBytes?: number;
  },
): ClassifiedBundle {
  const timeService = options.time ?? createTimeService();
  const sourceDetected = detectImportSource(entries, archiveName, requestedSource);
  const allPaths = new Set(entries.map((entry) => entry.path));
  const counts = emptyExportImportCounts();
  const items: ExportImportItem[] = [];
  const payloads = new Map<string, Buffer>();
  const warnings: string[] = [];
  const maxSingleFileBytes = options.maxSingleFileBytes ?? EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES;
  const folderPrefix = options.destinationFolderLabel ? `${options.destinationFolderLabel}/` : "";
  const calendarTarget = options.calendarLabel ?? "Primary calendar";

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const id = randomUUID();
    const ext = extensionOf(entry.path);
    const mediaType = inferMediaType(entry.path, entry.mediaType);
    const sizeBytes = entry.data.byteLength;
    counts.totalItems++;

    // 1. Explicitly exclude chat history from every source.
    if (isChatHistoryPath(entry.path)) {
      counts.willSkip++;
      counts.chatSkipped++;
      items.push({
        id,
        jobId,
        index,
        sourcePath: entry.path,
        kind: "chat_history",
        targetApp: "none",
        mediaType,
        sizeBytes,
        estimatedCount: 0,
        status: "will_skip",
        reason: CHAT_HISTORY_SKIP_REASON,
      });
      continue;
    }

    // 2. Skip export metadata sidecar files cleanly.
    if (isMetadataSidecar(entry.path, sourceDetected, allPaths)) {
      counts.willSkip++;
      items.push({
        id,
        jobId,
        index,
        sourcePath: entry.path,
        kind: "unsupported",
        targetApp: "none",
        mediaType,
        sizeBytes,
        estimatedCount: 0,
        status: "will_skip",
        reason: SIDECAR_SKIP_REASON,
      });
      continue;
    }

    // 3. Reject executable and script files for security.
    if (DISALLOWED_EXTENSIONS.has(ext)) {
      counts.willSkip++;
      items.push({
        id,
        jobId,
        index,
        sourcePath: entry.path,
        kind: "unsupported",
        targetApp: "none",
        mediaType,
        sizeBytes,
        estimatedCount: 0,
        status: "will_skip",
        reason: EXECUTABLE_SKIP_REASON,
      });
      continue;
    }

    // 4. Reject oversized individual files.
    if (sizeBytes > maxSingleFileBytes) {
      counts.willSkip++;
      items.push({
        id,
        jobId,
        index,
        sourcePath: entry.path,
        kind: "invalid",
        targetApp: "none",
        mediaType,
        sizeBytes,
        estimatedCount: 0,
        status: "will_skip",
        reason: `File exceeds single-file import size limit (${Math.floor(maxSingleFileBytes / (1024 * 1024))} MiB).`,
      });
      continue;
    }

    // 5. Calendar (.ics) files.
    if (ext === "ics" || entry.hint === "calendar") {
      try {
        const parsed = parseIcsEvents(entry.data.toString("utf8"), timeService);
        if (parsed.events.length === 0) {
          counts.willSkip++;
          items.push({
            id,
            jobId,
            index,
            sourcePath: entry.path,
            kind: "calendar_ics",
            targetApp: "calendar",
            targetPath: calendarTarget,
            targetKind: "events",
            mediaType: "text/calendar",
            sizeBytes,
            estimatedCount: 0,
            status: "will_skip",
            reason: "No valid VEVENT entries found in iCalendar file.",
          });
          continue;
        }
        for (const w of parsed.warnings.slice(0, 5)) warnings.push(`${entry.path}: ${w}`);
        counts.willImport++;
        counts.calendarFiles++;
        counts.calendarEvents += parsed.events.length;
        payloads.set(id, entry.data);
        items.push({
          id,
          jobId,
          index,
          sourcePath: entry.path,
          kind: "calendar_ics",
          targetApp: "calendar",
          targetPath: calendarTarget,
          targetKind: "events",
          mediaType: "text/calendar",
          sizeBytes,
          estimatedCount: parsed.events.length,
          status: "will_import",
        });
      } catch (error) {
        counts.willSkip++;
        items.push({
          id,
          jobId,
          index,
          sourcePath: entry.path,
          kind: "invalid",
          targetApp: "calendar",
          targetPath: calendarTarget,
          mediaType: "text/calendar",
          sizeBytes,
          estimatedCount: 0,
          status: "will_skip",
          reason: error instanceof Error ? error.message : "Malformed iCalendar (.ics) file.",
        });
      }
      continue;
    }

    // 6. Contacts vCard (.vcf / .vcard) files.
    if (ext === "vcf" || ext === "vcard") {
      if (sizeBytes > EXPORT_IMPORT_MAX_VCARD_BYTES) {
        counts.willSkip++;
        items.push({
          id,
          jobId,
          index,
          sourcePath: entry.path,
          kind: "invalid",
          targetApp: "contacts",
          targetPath: "Personal contacts",
          mediaType: "text/vcard",
          sizeBytes,
          estimatedCount: 0,
          status: "will_skip",
          reason: `vCard file exceeds maximum allowed size (${Math.floor(EXPORT_IMPORT_MAX_VCARD_BYTES / (1024 * 1024))} MiB).`,
        });
        continue;
      }
      const checked = countVCardEntries(entry.data.toString("utf8"));
      if (checked.error || checked.count === 0) {
        counts.willSkip++;
        items.push({
          id,
          jobId,
          index,
          sourcePath: entry.path,
          kind: "invalid",
          targetApp: "contacts",
          targetPath: "Personal contacts",
          mediaType: "text/vcard",
          sizeBytes,
          estimatedCount: 0,
          status: "will_skip",
          reason: checked.error ?? "vCard file contains no contacts.",
        });
        continue;
      }
      counts.willImport++;
      counts.contactFiles++;
      counts.contacts += checked.count;
      payloads.set(id, entry.data);
      items.push({
        id,
        jobId,
        index,
        sourcePath: entry.path,
        kind: "contacts_vcard",
        targetApp: "contacts",
        targetPath: "Personal contacts",
        targetKind: "contacts",
        mediaType: "text/vcard",
        sizeBytes,
        estimatedCount: checked.count,
        status: "will_import",
      });
      continue;
    }

    // 7. Contacts CSV or XLSX address book tables (Google Takeout Contacts, Feishu, DingTalk, or explicit hint).
    if ((ext === "csv" || ext === "xlsx") && entry.hint !== "drive") {
      const explicitlyContacts = entry.hint === "contacts" || isContactsPath(entry.path);
      const inspectTable = explicitlyContacts || sourceDetected === "feishu" || sourceDetected === "dingtalk";
      if (inspectTable) {
        try {
          const rows = ext === "csv"
            ? parseCsvRows(entry.data.toString("utf8"))
            : readXlsxRows(entry.data);
          if (rows.length >= 2 && (explicitlyContacts || looksLikeContactsTable(rows[0]))) {
            const parsed = parseContactsTable(rows);
            if (parsed.entries.length > 0) {
              for (const w of parsed.warnings.slice(0, 5)) warnings.push(`${entry.path}: ${w}`);
              counts.willImport++;
              counts.contactFiles++;
              counts.contacts += parsed.entries.length;
              payloads.set(id, entry.data);
              items.push({
                id,
                jobId,
                index,
                sourcePath: entry.path,
                kind: "contacts_table",
                targetApp: "contacts",
                targetPath: "Personal contacts",
                targetKind: "contacts",
                mediaType,
                sizeBytes,
                estimatedCount: parsed.entries.length,
                status: "will_import",
              });
              continue;
            }
            if (explicitlyContacts) {
              counts.willSkip++;
              items.push({
                id,
                jobId,
                index,
                sourcePath: entry.path,
                kind: "contacts_table",
                targetApp: "contacts",
                targetPath: "Personal contacts",
                targetKind: "contacts",
                mediaType,
                sizeBytes,
                estimatedCount: 0,
                status: "will_skip",
                reason: "Address book table contains no valid contact rows.",
              });
              continue;
            }
          } else if (explicitlyContacts) {
            counts.willSkip++;
            items.push({
              id,
              jobId,
              index,
              sourcePath: entry.path,
              kind: "invalid",
              targetApp: "contacts",
              targetPath: "Personal contacts",
              mediaType,
              sizeBytes,
              estimatedCount: 0,
              status: "will_skip",
              reason: "Address book table is empty or missing a header row.",
            });
            continue;
          }
        } catch (error) {
          if (explicitlyContacts) {
            counts.willSkip++;
            items.push({
              id,
              jobId,
              index,
              sourcePath: entry.path,
              kind: "invalid",
              targetApp: "contacts",
              targetPath: "Personal contacts",
              mediaType,
              sizeBytes,
              estimatedCount: 0,
              status: "will_skip",
              reason: error instanceof Error ? error.message : "Address book table could not be parsed.",
            });
            continue;
          }
          // Non-explicit spreadsheet that failed table inspection falls through to Drive as a regular file.
        }
      }
    }

    // 8. Drive documents & ordinary files (preserving nested folder hierarchy).
    const relTarget = normalizeDriveTargetPath(entry.path, sourceDetected);
    const officeKind = options.convertOffice ? officeKindForExtension(ext) : undefined;
    const targetKind = officeKind ?? "upload";
    counts.willImport++;
    counts.driveFiles++;
    counts.estimatedDriveBytes += sizeBytes;
    payloads.set(id, entry.data);
    items.push({
      id,
      jobId,
      index,
      sourcePath: entry.path,
      kind: "drive_file",
      targetApp: "drive",
      targetPath: `${folderPrefix}${relTarget}`,
      targetKind,
      mediaType,
      sizeBytes,
      estimatedCount: 1,
      status: "will_import",
    });
  }

  return { sourceDetected, items, payloads, counts, warnings };
}
