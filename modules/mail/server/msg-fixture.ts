import type { Entry } from "@kenjiuno/msgreader/lib/Burner.js";

/*
 * Small Outlook .msg files for the tests (MS-OXMSG), written with the compound file writer of the reader the
 * workspace uses, so that no binary from elsewhere is committed. Only what a message needs to be read: its subject,
 * sender, recipients, date, text and HTML, and its files as MAPI properties, each a stream of its own.
 */

export interface MsgFixture {
  subject: string;
  from: { name?: string; address: string };
  to?: string[];
  cc?: string[];
  /** When it was sent (PidTagClientSubmitTime). */
  date?: Date;
  text?: string;
  html?: string;
  messageId?: string;
  files?: { name: string; type: string; bytes: Uint8Array; cid?: string }[];
}

// The compound file's entry kinds (MS-CFB 2.6.1), as the writer's TypeEnum numbers them.
const STORAGE = 1, STREAM = 2, ROOT = 5;
const unicode = (value: string) => Buffer.from(`${value}\0`, "utf16le");
/** A property kept in the property stream itself: its tag, flags (readable and writable) and eight bytes of value. */
function fixed(tag: number, value: Buffer) {
  const entry = Buffer.alloc(16);
  entry.writeUInt32LE(tag >>> 0, 0);
  entry.writeUInt32LE(6, 4);
  value.copy(entry, 8, 0, Math.min(8, value.byteLength));
  return entry;
}
const integer = (value: number) => { const bytes = Buffer.alloc(8); bytes.writeUInt32LE(value, 0); return bytes; };
function fileTime(date: Date) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(date.getTime()) * 10_000n + 116_444_736_000_000_000n, 0);
  return bytes;
}

/** Writes the .msg's bytes. */
export async function writeMsg(message: MsgFixture): Promise<Uint8Array> {
  const { burn } = await import("@kenjiuno/msgreader/lib/Burner.js");
  const entries: Entry[] = [{ name: "Root Entry", type: ROOT as Entry["type"], children: [], length: 0 }];
  const add = (parent: number, entry: Entry) => { entries.push(entry); entries[parent].children!.push(entries.length - 1); return entries.length - 1; };
  const stream = (parent: number, name: string, bytes: Uint8Array) => add(parent, { name, type: STREAM as Entry["type"], length: bytes.byteLength, binaryProvider: () => Uint8Array.from(bytes) });
  const storage = (name: string) => add(0, { name, type: STORAGE as Entry["type"], children: [], length: 0 });
  const text = (parent: number, id: string, value: string) => stream(parent, `__substg1.0_${id}001F`, unicode(value));

  const to = message.to ?? [], cc = message.cc ?? [], files = message.files ?? [];
  // The message's property stream: a header of 32 bytes (counts of recipients and files), then fixed properties.
  const header = Buffer.alloc(32);
  header.writeUInt32LE(to.length + cc.length, 8);
  header.writeUInt32LE(files.length, 12);
  header.writeUInt32LE(to.length + cc.length, 16);
  header.writeUInt32LE(files.length, 20);
  const properties = [header, fixed(0x3fde0003, integer(65001))];
  if (message.date) properties.push(fixed(0x00390040, fileTime(message.date)));
  stream(0, "__properties_version1.0", Buffer.concat(properties));
  text(0, "001A", "IPM.Note");
  text(0, "0037", message.subject);
  if (message.from.name) text(0, "0C1A", message.from.name);
  text(0, "0C1E", "SMTP");
  text(0, "0C1F", message.from.address);
  text(0, "5D01", message.from.address);
  if (message.text !== undefined) text(0, "1000", message.text);
  if (message.html !== undefined) stream(0, "__substg1.0_10130102", Buffer.from(message.html, "utf8"));
  if (message.messageId) text(0, "1035", `<${message.messageId}>`);

  [...to.map((address) => ({ address, kind: 1 })), ...cc.map((address) => ({ address, kind: 2 }))].forEach((recipient, index) => {
    const folder = storage(`__recip_version1.0_#${index.toString(16).toUpperCase().padStart(8, "0")}`);
    stream(folder, "__properties_version1.0", Buffer.concat([Buffer.alloc(8), fixed(0x0c150003, integer(recipient.kind))]));
    text(folder, "3001", recipient.address);
    text(folder, "3002", "SMTP");
    text(folder, "3003", recipient.address);
    text(folder, "39FE", recipient.address);
  });
  files.forEach((file, index) => {
    const folder = storage(`__attach_version1.0_#${index.toString(16).toUpperCase().padStart(8, "0")}`);
    stream(folder, "__properties_version1.0", Buffer.concat([Buffer.alloc(8), fixed(0x37050003, integer(1)), ...(file.cid ? [fixed(0x7ffe000b, integer(1))] : [])]));
    text(folder, "3707", file.name);
    text(folder, "3001", file.name);
    text(folder, "370E", file.type);
    if (file.cid) text(folder, "3712", file.cid);
    stream(folder, "__substg1.0_37010102", file.bytes);
  });
  return burn(entries);
}
