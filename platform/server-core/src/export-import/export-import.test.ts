import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { createTimeService } from "@open-workspace/intl/time";
import { createZipArchive } from "../data-export.ts";
import {
  CHAT_HISTORY_SKIP_REASON,
  classifyImportBundle,
  EXECUTABLE_SKIP_REASON,
  SIDECAR_SKIP_REASON,
} from "./classify.ts";
import { looksLikeContactsTable, neutralizeFormulaCell, parseContactsTable, parseCsvRows } from "./contacts-table.ts";
import { parseIcsEvents, unfoldIcsLines } from "./ics.ts";
import { exportImportRepositoryContract, memoryExportImports } from "./repository.ts";
import { readXlsxRows } from "./xlsx.ts";
import { readArchiveSafely, sanitizeRelativeImportPath } from "./zip.ts";

/** Builds a raw ZIP entry without path normalization so security tests can craft malicious ZIPs (zip-slip, symlinks, zip bombs). */
function buildRawZip(
  entries: {
    name: string;
    data: Buffer;
    method?: 0 | 8;
    flags?: number;
    externalAttrs?: number;
    versionMadeBy?: number;
    overrideUncompressedSize?: number;
    overrideCrc?: number;
  }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const checksum = entry.overrideCrc ?? (crc32(entry.data) >>> 0);
    const uncompressedSize = entry.overrideUncompressedSize ?? entry.data.length;
    const flags = entry.flags ?? 0x0800;
    const versionMadeBy = entry.versionMadeBy ?? (3 << 8) | 20;
    const externalAttrs = entry.externalAttrs ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(externalAttrs, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function makeSimpleXlsx(rows: string[][]): Buffer {
  const shared: string[] = [];
  const sharedIdx = new Map<string, number>();
  const intern = (s: string): number => {
    const existing = sharedIdx.get(s);
    if (existing !== undefined) return existing;
    const idx = shared.length;
    shared.push(s);
    sharedIdx.set(s, idx);
    return idx;
  };
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colName = (index: number): string => {
    let n = index + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const rowXml = rows.map((row, rIdx) => {
    const cells = row.map((cell, cIdx) => {
      const ref = `${colName(cIdx)}${rIdx + 1}`;
      const idx = intern(cell);
      return `<c r="${ref}" t="s"><v>${idx}</v></c>`;
    }).join("");
    return `<row r="${rIdx + 1}">${cells}</row>`;
  }).join("");

  const sharedXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Contacts" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;

  return createZipArchive([
    { path: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { path: "xl/_rels/workbook.xml.rels", data: Buffer.from(relsXml, "utf8") },
    { path: "xl/sharedStrings.xml", data: Buffer.from(sharedXml, "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") },
  ]);
}

exportImportRepositoryContract("memory", memoryExportImports);

test("zip security: rejects zip-slip traversal, absolute paths, Windows drives, null bytes, symlinks, encrypted entries, and zip bombs", () => {
  // Path sanitization edge cases.
  assert.equal(sanitizeRelativeImportPath("Takeout/Drive/Docs/plan.docx"), "Takeout/Drive/Docs/plan.docx");
  for (const bad of ["../evil.txt", "a/../../etc/passwd", "/etc/passwd", "\\windows\\win.ini", "C:\\Windows\\cmd.exe", "a/b\0c.txt", "a/./b.txt"]) {
    assert.throws(() => sanitizeRelativeImportPath(bad), { code: "invalid_input" });
  }

  // Zip-slip inside ZIP archive.
  const slipZip = buildRawZip([{ name: "../../outside.txt", data: Buffer.from("pwn") }]);
  assert.throws(() => readArchiveSafely(slipZip), /path traversal/i);

  // Absolute path inside ZIP archive.
  const absZip = buildRawZip([{ name: "/etc/shadow", data: Buffer.from("nope") }]);
  assert.throws(() => readArchiveSafely(absZip), /absolute paths/i);

  // Unix symlink inside ZIP archive (S_IFLNK = 0o120777 << 16).
  const symlinkZip = buildRawZip([{
    name: "Takeout/Drive/link.txt",
    data: Buffer.from("/etc/passwd"),
    externalAttrs: (0o120777 << 16) >>> 0,
  }]);
  assert.throws(() => readArchiveSafely(symlinkZip), /symbolic link/i);

  // Encrypted ZIP entry.
  const encryptedZip = buildRawZip([{ name: "secret.txt", data: Buffer.from("abc"), flags: 0x0801 }]);
  assert.throws(() => readArchiveSafely(encryptedZip), /password-protected|encrypted/i);

  // Zip bomb: highly compressible zeros exceeding compression ratio cap (512 KiB zeros -> ~500 bytes compressed, ratio > 1000:1).
  const bombData = Buffer.alloc(512 * 1024, 0x41);
  const bombZip = buildRawZip([{ name: "bomb.txt", data: bombData, method: 8 }]);
  assert.throws(() => readArchiveSafely(bombZip, { maxCompressionRatio: 100 }), /compression ratio|zip bomb/i);

  // Forged uncompressedSize (header claims 10 bytes, actual inflate outputs 200 KiB).
  const forgedZip = buildRawZip([{
    name: "forged.txt",
    data: Buffer.alloc(200 * 1024, 0x42),
    method: 8,
    overrideUncompressedSize: 10,
  }]);
  assert.throws(() => readArchiveSafely(forgedZip, { maxCompressionRatio: 100 }), /zip bomb|exceeded safety limit|size does not match/i);

  // Entry count limit.
  const tooMany = buildRawZip(Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from("x") })));
  assert.throws(() => readArchiveSafely(tooMany, { maxEntries: 10 }), /exceeding the maximum limit of 10/i);

  // CRC-32 tampering detection.
  const tampered = buildRawZip([{ name: "good.txt", data: Buffer.from("hello"), overrideCrc: 0xdeadbeef }]);
  assert.throws(() => readArchiveSafely(tampered), /CRC-32/i);

  // Zip-slip disguised as OS archive junk MUST still reject (sanitize BEFORE junk filter).
  const slipJunkFile = buildRawZip([{ name: "../../../.DS_Store", data: Buffer.from("junk") }]);
  assert.throws(() => readArchiveSafely(slipJunkFile), /path traversal/i);
  const slipJunkDir = buildRawZip([{ name: "../__MACOSX/", data: Buffer.alloc(0), method: 0 }]);
  assert.throws(() => readArchiveSafely(slipJunkDir), /path traversal/i);

  // Trusted readback with maxCompressionRatio: Infinity allows highly compressible data while enforcing size caps.
  const sparseExtracted = readArchiveSafely(bombZip, {
    maxCompressionRatio: Number.POSITIVE_INFINITY,
    maxSingleFileBytes: 1024 * 1024,
    maxUncompressedBytes: 1024 * 1024,
  });
  assert.equal(sparseExtracted.length, 1);
  assert.equal(sparseExtracted[0].data.byteLength, 512 * 1024);

  // Valid ZIP with __MACOSX junk ignored cleanly.
  const cleanZip = buildRawZip([
    { name: "__MACOSX/._notes.txt", data: Buffer.from("junk") },
    { name: "Takeout/Drive/notes.txt", data: Buffer.from("Hello world") },
  ]);
  const extracted = readArchiveSafely(cleanZip);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].path, "Takeout/Drive/notes.txt");
  assert.equal(extracted[0].data.toString("utf8"), "Hello world");
});

test("ics parser: unfolds CRLF+space/tab, handles UTC, TZID, Windows TZ alias, floating, all-day, RRULE, ATTENDEE, and enforces bounds without ReDoS", () => {
  const time = createTimeService();
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//BP53//EN",
    "BEGIN:VEVENT",
    "UID:evt-utc-1@example.com",
    "SUMMARY:Quarterly Review\\, Part ",
    " 1",
    "DESCRIPTION:Line one\\nLine ",
    "\ttwo",
    "LOCATION:Room 402\\; Floor 4",
    "DTSTART:20261210T090000Z",
    "DTEND:20261210T103000Z",
    "RRULE:FREQ=WEEKLY;COUNT=4",
    "ATTENDEE;CN=\"Ada Lovelace\":mailto:ada@example.com",
    "ATTENDEE:mailto:grace@example.com",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-allday-2@example.com",
    "SUMMARY:Company Offsite",
    "DTSTART;VALUE=DATE:20261215",
    "DTEND;VALUE=DATE:20261217",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-tz-3@example.com",
    "SUMMARY:Shanghai Standup",
    "DTSTART;TZID=\"China Standard Time\":20261211T100000",
    "DTEND;TZID=\"China Standard Time\":20261211T103000",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Floating Reminder",
    "DTSTART:20261212T140000",
    "DURATION:PT45M",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const unfolded = unfoldIcsLines(ics);
  assert.ok(unfolded.includes("SUMMARY:Quarterly Review\\, Part 1"));
  assert.ok(unfolded.includes("DESCRIPTION:Line one\\nLine two"));

  const parsed = parseIcsEvents(ics, time);
  assert.equal(parsed.events.length, 4);

  const utc = parsed.events.find((e) => e.series.uid === "evt-utc-1@example.com")!;
  assert.equal(utc.title, "Quarterly Review, Part 1");
  assert.equal(utc.description, "Line one\nLine two");
  assert.equal(utc.location, "Room 402; Floor 4");
  assert.equal(utc.series.time.kind, "instant");
  assert.equal(utc.series.recurrence, "FREQ=WEEKLY;COUNT=4");
  assert.deepEqual(utc.attendees.map((a) => a.email), ["ada@example.com", "grace@example.com"]);
  assert.equal(utc.attendees[0].name, "Ada Lovelace");

  const allDay = parsed.events.find((e) => e.series.uid === "evt-allday-2@example.com")!;
  assert.equal(allDay.series.time.kind, "allDay");
  if (allDay.series.time.kind === "allDay") {
    assert.equal(allDay.series.time.start, "2026-12-15");
    assert.equal(allDay.series.time.end, "2026-12-17");
  }

  const shanghai = parsed.events.find((e) => e.series.uid === "evt-tz-3@example.com")!;
  assert.equal(shanghai.series.time.kind, "zoned");
  if (shanghai.series.time.kind === "zoned") {
    assert.equal(shanghai.series.time.timeZone, "Asia/Shanghai");
  }

  const floating = parsed.events.find((e) => e.title === "Floating Reminder")!;
  assert.equal(floating.series.time.kind, "floating");
  assert.ok(floating.series.uid.startsWith("ics-generated-"));

  // Enforce maxEvents bound cleanly.
  assert.throws(() => parseIcsEvents(ics, time, { maxEvents: 2 }), /maximum limit of 2 events/i);

  // Linear-time stress check (100 KiB folded description must finish in milliseconds).
  const hugeDesc = `DESCRIPTION:${"a".repeat(50_000)}\r\n ${"b".repeat(50_000)}`;
  const start = Date.now();
  const stress = parseIcsEvents(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:stress\r\nSUMMARY:Big\r\n${hugeDesc}\r\nDTSTART:20261210T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`, time);
  assert.equal(stress.events[0].description?.length, 100_000);
  assert.ok(Date.now() - start < 2000);
});

test("contacts table & xlsx parser: parses Feishu/DingTalk Chinese and English headers with OWASP formula neutralization", () => {
  // Formula neutralization checks.
  assert.equal(neutralizeFormulaCell("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0");
  assert.equal(neutralizeFormulaCell("+2+3"), "'+2+3");
  assert.equal(neutralizeFormulaCell("-1+1"), "'-1+1");
  assert.equal(neutralizeFormulaCell("@SUM(1+1)"), "'@SUM(1+1)");
  assert.equal(neutralizeFormulaCell("  =HYPERLINK(\"http://evil\")"), "'=HYPERLINK(\"http://evil\")");
  assert.equal(neutralizeFormulaCell("+86 13800138000", { allowPhonePlus: true }), "+86 13800138000");
  assert.equal(neutralizeFormulaCell("+cmd|calc", { allowPhonePlus: true }), "'+cmd|calc");

  // Feishu/DingTalk Chinese XLSX address book.
  const xlsxBuf = makeSimpleXlsx([
    ["\u59d3\u540d", "\u90ae\u7bb1", "\u624b\u673a\u53f7", "\u90e8\u95e8", "\u804c\u4f4d", "\u516c\u53f8"],
    ["\u5f20\u4e09", "zhangsan@acme.example", "+86 13800138000", "\u7814\u53d1\u90e8", "\u9ad8\u7ea7\u5de5\u7a0b\u5e08", "\u661f\u8fb0\u79d1\u6280"],
    ["=SUM(A1:A2)", "evil@acme.example", "+1-555-0101", "=HYPERLINK(\"http://x\")", "@Admin", "-Corp"],
  ]);
  const rows = readXlsxRows(xlsxBuf);
  assert.equal(rows.length, 3);
  assert.equal(looksLikeContactsTable(rows[0]), true);
  assert.equal(looksLikeContactsTable(["Item", "Cost", "Total"]), false);

  const parsed = parseContactsTable(rows);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].name.full, "\u5f20\u4e09");
  assert.deepEqual(parsed.entries[0].emails, ["zhangsan@acme.example"]);
  assert.equal(parsed.entries[0].phones[0].value, "+86 13800138000");
  assert.equal(parsed.entries[0].company, "\u661f\u8fb0\u79d1\u6280");
  assert.equal(parsed.entries[0].title, "\u9ad8\u7ea7\u5de5\u7a0b\u5e08");
  assert.deepEqual(parsed.entries[0].labels, ["\u7814\u53d1\u90e8"]);

  // Verify OWASP formula neutralization on malicious cells.
  assert.equal(parsed.entries[1].name.full, "'=SUM(A1:A2)");
  assert.equal(parsed.entries[1].title, "'@Admin");
  assert.equal(parsed.entries[1].company, "'-Corp");
  assert.deepEqual(parsed.entries[1].labels, ["'=HYPERLINK(\"http://x\")"]);

  // Reject XXE DOCTYPE inside XLSX worksheet, workbook.xml, and workbook.xml.rels.
  const xxeXlsx = createZipArchive([
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from("<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><worksheet/>", "utf8") },
  ]);
  assert.throws(() => readXlsxRows(xxeXlsx), /DTD/i);
  const xxeWorkbook = createZipArchive([
    { path: "xl/workbook.xml", data: Buffer.from("<!DOCTYPE wb [<!ENTITY e \"x\">]><workbook/>", "utf8") },
    { path: "xl/_rels/workbook.xml.rels", data: Buffer.from("<Relationships/>", "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from("<worksheet><sheetData/></worksheet>", "utf8") },
  ]);
  assert.throws(() => readXlsxRows(xxeWorkbook), /DTD/i);
  const xxeRels = createZipArchive([
    { path: "xl/workbook.xml", data: Buffer.from("<workbook/>", "utf8") },
    { path: "xl/_rels/workbook.xml.rels", data: Buffer.from("<!DOCTYPE rels [<!ENTITY e \"x\">]><Relationships/>", "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from("<worksheet><sheetData/></worksheet>", "utf8") },
  ]);
  assert.throws(() => readXlsxRows(xxeRels), /DTD/i);

  // Pretty-printed multiline <si\n> and <row\n> XML tags parse cleanly.
  const multilineXlsx = createZipArchive([
    { path: "xl/sharedStrings.xml", data: Buffer.from("<sst><si\n><t>Name</t></si><si\r\n><t>Ada</t></si></sst>", "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from("<worksheet><sheetData><row\n r=\"1\"><c\n r=\"A1\" t=\"s\"><v>0</v></c></row><row\t r=\"2\"><c\t r=\"A2\" t=\"s\"><v>1</v></c></row></sheetData></worksheet>", "utf8") },
  ]);
  assert.deepEqual(readXlsxRows(multilineXlsx), [["Name"], ["Ada"]]);

  // CSV parsing check.
  const csvRows = parseCsvRows("Name,Email,Mobile,Department,Title,Organization\nAlice,alice@example.com,+1 555-0199,Product,PM,Acme\n");
  const csvParsed = parseContactsTable(csvRows);
  assert.equal(csvParsed.entries[0].name.full, "Alice");
  assert.equal(csvParsed.entries[0].company, "Acme");
});

test("classifier: auto-detects Google Takeout, Feishu, DingTalk, skips chat history/sidecars/executables, and preserves folder trees", () => {
  const time = createTimeService();
  const sampleIcs = Buffer.from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u1\r\nSUMMARY:Sync\r\nDTSTART:20261210T090000Z\r\nDTEND:20261210T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR", "utf8");
  const sampleVcf = Buffer.from("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Linus\r\nEMAIL:linus@example.com\r\nEND:VCARD\r\n", "utf8");

  const takeout = classifyImportBundle("job-1", [
    { path: "Takeout/Drive/Projects/Q4/Roadmap.docx", data: Buffer.from("docx-bytes") },
    { path: "Takeout/Drive/Projects/Q4/Roadmap.docx.json", data: Buffer.from("{}") },
    { path: "Takeout/Drive/Notes.md", data: Buffer.from("# Notes") },
    { path: "Takeout/Calendar/primary.ics", data: sampleIcs },
    { path: "Takeout/Contacts/All Contacts/contacts.vcf", data: sampleVcf },
    { path: "Takeout/Google Chat/Groups/Space1/messages.json", data: Buffer.from("[]") },
    { path: "Takeout/Drive/script.sh", data: Buffer.from("#!/bin/sh\necho hi") },
  ], "takeout-2026.zip", "auto", { time, convertOffice: true, destinationFolderLabel: "Google Takeout Import" });

  assert.equal(takeout.sourceDetected, "google_takeout");
  assert.equal(takeout.counts.willImport, 4);
  assert.equal(takeout.counts.willSkip, 3);
  assert.equal(takeout.counts.driveFiles, 2);
  assert.equal(takeout.counts.calendarEvents, 1);
  assert.equal(takeout.counts.contacts, 1);
  assert.equal(takeout.counts.chatSkipped, 1);

  const roadmap = takeout.items.find((i) => i.sourcePath.endsWith("Roadmap.docx"))!;
  assert.equal(roadmap.status, "will_import");
  assert.equal(roadmap.targetKind, "doc");
  assert.equal(roadmap.targetPath, "Google Takeout Import/Projects/Q4/Roadmap.docx");

  const sidecar = takeout.items.find((i) => i.sourcePath.endsWith("Roadmap.docx.json"))!;
  assert.equal(sidecar.status, "will_skip");
  assert.equal(sidecar.reason, SIDECAR_SKIP_REASON);

  const chat = takeout.items.find((i) => i.sourcePath.includes("Google Chat"))!;
  assert.equal(chat.status, "will_skip");
  assert.equal(chat.kind, "chat_history");
  assert.equal(chat.reason, CHAT_HISTORY_SKIP_REASON);

  const script = takeout.items.find((i) => i.sourcePath.endsWith("script.sh"))!;
  assert.equal(script.status, "will_skip");
  assert.equal(script.reason, EXECUTABLE_SKIP_REASON);

  // Feishu export with XLSX address book + regular XLSX budget + Chinese chat history.
  const contactsXlsx = makeSimpleXlsx([
    ["\u59d3\u540d", "\u90ae\u7bb1", "\u90e8\u95e8"],
    ["\u674e\u56db", "lisi@acme.example", "\u4ea7\u54c1\u90e8"],
  ]);
  const budgetXlsx = makeSimpleXlsx([
    ["Category", "Q1", "Q2"],
    ["Hosting", "1000", "1200"],
  ]);
  const feishu = classifyImportBundle("job-2", [
    { path: "Feishu/Docs/Budget.xlsx", data: budgetXlsx },
    { path: "Feishu/Directory.xlsx", data: contactsXlsx },
    { path: "Feishu/\u804a\u5929\u8bb0\u5f55.json", data: Buffer.from("[]") },
  ], "feishu-export.zip", "auto", { time, convertOffice: true, destinationFolderLabel: "Feishu Import" });

  assert.equal(feishu.sourceDetected, "feishu");
  assert.equal(feishu.counts.driveFiles, 1);
  assert.equal(feishu.counts.contactFiles, 1);
  assert.equal(feishu.counts.contacts, 1);
  assert.equal(feishu.counts.chatSkipped, 1);
  assert.equal(feishu.items.find((i) => i.sourcePath.endsWith("Budget.xlsx"))?.targetApp, "drive");
  assert.equal(feishu.items.find((i) => i.sourcePath.endsWith("Budget.xlsx"))?.targetKind, "sheet");
  assert.equal(feishu.items.find((i) => i.sourcePath.endsWith("Directory.xlsx"))?.targetApp, "contacts");

  // English chat history filenames in HTML, CSV, and TXT formats are skipped cleanly; oversized vCard (>10 MiB) is skipped.
  const extraChecks = classifyImportBundle("job-3", [
    { path: "exports/team_chat_history.html", data: Buffer.from("<html>chat</html>") },
    { path: "exports/chathistory.csv", data: Buffer.from("a,b\n1,2\n") },
    { path: "exports/hangouts.txt", data: Buffer.from("hello") },
    { path: "exports/huge.vcf", data: Buffer.alloc(10 * 1024 * 1024 + 16, 0x41) },
  ], "export.zip", "files", { time, convertOffice: true, destinationFolderLabel: "Imported Files" });
  assert.equal(extraChecks.counts.chatSkipped, 3);
  assert.equal(extraChecks.counts.willImport, 0);
  assert.equal(extraChecks.counts.willSkip, 4);
  for (const chatFile of ["team_chat_history.html", "chathistory.csv", "hangouts.txt"]) {
    const item = extraChecks.items.find((entry) => entry.sourcePath.endsWith(chatFile))!;
    assert.equal(item.kind, "chat_history");
    assert.equal(item.reason, CHAT_HISTORY_SKIP_REASON);
  }
  const hugeVcf = extraChecks.items.find((entry) => entry.sourcePath.endsWith("huge.vcf"))!;
  assert.equal(hugeVcf.status, "will_skip");
  assert.match(hugeVcf.reason ?? "", /vCard file exceeds maximum allowed size/i);
});
