import { parentPort, workerData } from "node:worker_threads";
import type { FieldsData, default as MsgReaderClass } from "@kenjiuno/msgreader";
import type { CFolder } from "@kenjiuno/msgreader/lib/Reader.js";
import { bodyOfCompressedRtf, decoderOf, RtfError, type RtfBody } from "./rtf.ts";
import { textOfHtml } from "./text.ts";

/*
 * Reads an Outlook .msg (MS-OXMSG: an OLE compound file, MS-CFB, holding MAPI properties) in a worker thread of its
 * own (msg.ts starts it), so that a file made to make the reader loop, nest or allocate without end costs this worker
 * and never the server: msg.ts gives it a time and a heap of its own and ends it past them. The reader is loaded here
 * with import() only, so a server that previews no .msg never loads it.
 *
 * A message whose only body is Outlook's compressed RTF (PidTagRtfCompressed) is read from it (rtf.ts): the HTML or text
 * a mail program encapsulated in it, or its own text. The HTML that some Outlook versions keep only there is read from
 * it too when the file keeps text beside it and no HTML.
 *
 * Nothing in the file is followed: what it names outside itself (a remote picture, a link) stays text for the
 * service to clean as it cleans an .eml's (html.ts), and its files are only listed and read.
 */

/** How deep messages attached inside messages are read: deeper ones are listed as files and not opened. */
const NESTING = 8;
/** How many streams and storages a .msg may hold: a mail with many files has some hundreds. */
const ENTRIES = 20_000;

/** What the worker answers: the message's headers, text, HTML and files, or why it could not be read. */
export type MsgAnswer =
  | { ok: true; from: string; to: string[]; cc: string[]; subject: string; date?: number; text: string; html?: string; files: MsgFile[] }
  | { ok: false; reason: string };
export interface MsgFile { name: string; type: string; bytes: Uint8Array; cid?: string; inline?: boolean }

class Refused extends Error {}

/**
 * Checks the compound file's directory before the reader reads a stream: each stream within the file's own size and
 * not too many of them, since the reader allocates what a stream says it holds before reading it.
 */
function checkDirectory(root: CFolder, size: number) {
  let entries = 0;
  const visit = (folder: CFolder, depth: number) => {
    if (depth > NESTING * 2 + 4) throw new Refused("its folders are nested deeper than a message holds.");
    for (const stream of folder.fileNameSets()) {
      if (++entries > ENTRIES) throw new Refused("it holds more parts than a message does.");
      if (stream.length < 0 || stream.length > size) throw new Refused("a part says it holds more than the whole file.");
    }
    for (const child of folder.subFolders()) {
      if (++entries > ENTRIES) throw new Refused("it holds more parts than a message does.");
      visit(child, depth + 1);
    }
  };
  visit(root, 0);
}

/** A person's address as an .msg keeps it: the SMTP address where there is one; an Exchange address is not mail's. */
function smtpOf(...candidates: (string | undefined)[]) {
  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (value && /^[^\s@<>]+@[^\s@<>]+$/.test(value)) return value.toLowerCase();
  }
  return undefined;
}
/** The Date of the transport headers, when the file keeps them and no submit time. */
const headerDate = (headers: string | undefined) => Date.parse(/^date:[ \t]*(.+)$/im.exec(headers ?? "")?.[1] ?? "");
const headerAddress = (headers: string | undefined) => /^from:[ \t]*(.+)$/im.exec(headers ?? "")?.[1]?.match(/[^\s<>,;:"]+@[^\s<>,;:"]+/)?.[0];

/** Reads the .msg's bytes into what a preview shows. */
export async function readMsgBytes(bytes: Uint8Array): Promise<MsgAnswer> {
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (bytes.byteLength < 512 || signature.some((byte, index) => bytes[index] !== byte)) return { ok: false, reason: "it is not an Outlook message, since it is not a compound file." };
  try {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    // The package is CommonJS: its class is the module's default, or that default's own default as Node imports it.
    const library = (await import("@kenjiuno/msgreader")).default as unknown as typeof MsgReaderClass & { default?: typeof MsgReaderClass };
    const MsgReader = library.default ?? library;
    const { Reader } = await import("@kenjiuno/msgreader/lib/Reader.js");
    const directory = new Reader(buffer);
    directory.parse();
    checkDirectory(directory.rootFolder(), bytes.byteLength);

    const reader = new MsgReader(buffer);
    const data = reader.getFileData();
    if (data.error || data.dataType !== "msg") return { ok: false, reason: "it is not an Outlook message." };
    const recipients = data.recipients ?? [];
    const addresses = (kind: "to" | "cc") => [...new Set(recipients.filter((entry) => (entry.recipType ?? "to") === kind).map((entry) => smtpOf(entry.smtpAddress, entry.email, entry.name)).filter((entry): entry is string => Boolean(entry)))];
    const date = Date.parse(data.clientSubmitTime ?? data.messageDeliveryTime ?? "") || headerDate(data.headers);
    let html = data.bodyHtml ?? (data.html ? decoderOf(data.internetCodepage).decode(data.html) : undefined);
    let text = (data.body ?? "").replace(/\r\n/g, "\n").trim();
    if (!html && data.compressedRtf?.byteLength) {
      let rtf: RtfBody | undefined;
      try {
        rtf = bodyOfCompressedRtf(data.compressedRtf);
      } catch (error) {
        // With text beside it the message still reads; with nothing else, the reader is told why its body is missing.
        if (!text) throw error instanceof RtfError ? new Refused(error.message) : error;
      }
      if (rtf?.kind === "html" && rtf.content.trim()) html = rtf.content;
      if (!text && rtf) text = rtf.kind === "html" ? textOfHtml(rtf.content) : rtf.content;
    }
    const files: MsgFile[] = (data.attachments ?? []).map((entry: FieldsData) => {
      const found = reader.getAttachment(entry);
      const inner = entry.innerMsgContent === true;
      const name = inner ? `${(entry.innerMsgContentFields?.subject || entry.name || "message").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").slice(0, 100)}.msg` : entry.fileName || entry.name || "attachment";
      const type = inner ? "application/vnd.ms-outlook" : (entry.attachMimeTag || "application/octet-stream").toLowerCase();
      const cid = entry.pidContentId?.trim().replace(/^<|>$/g, "");
      return { name, type, bytes: found.content, ...(cid ? { cid, inline: true } : {}) };
    });
    return {
      ok: true, from: smtpOf(data.senderSmtpAddress, data.sentRepresentingSmtpAddress, data.senderAddressType?.toUpperCase() === "SMTP" ? data.senderEmail : undefined, headerAddress(data.headers)) ?? "",
      to: addresses("to"), cc: addresses("cc"), subject: data.subject ?? "", ...(Number.isFinite(date) && date > 0 ? { date } : {}),
      text, ...(html ? { html } : {}), files,
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.message };
    // What the reader throws on a damaged file names its own internals; the reader of the mail is told it is damaged.
    return { ok: false, reason: "it is damaged, and its compound file cannot be read." };
  }
}

if (parentPort && (workerData as { msg?: unknown } | undefined)?.msg instanceof Uint8Array) {
  const port = parentPort;
  void readMsgBytes((workerData as { msg: Uint8Array }).msg).then((answer) => {
    port.postMessage(answer);
  });
}
