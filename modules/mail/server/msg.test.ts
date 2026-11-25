import assert from "node:assert/strict";
import { test } from "node:test";
import { writeMsg } from "./msg-fixture.ts";
import { readMsg } from "./msg.ts";

/*
 * An Outlook .msg read in its worker (MAIL-040): what it holds, and every way a file the sender made is refused with
 * why while the server goes on. The files are written here, with the reader's own compound file writer.
 */

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const sample = () => writeMsg({
  subject: "Quarterly plan", from: { name: "Dan", address: "Dan@Outlook.example" }, to: ["ada@openworkspace.test", "grace@openworkspace.test"], cc: ["erin@outlook.example"],
  date: new Date("2026-11-20T10:00:00Z"), text: "Line one\r\nLine two", html: "<p>Hello <img src=\"cid:logo@outlook\"></p>", messageId: "plan@outlook.example",
  files: [{ name: "notes.txt", type: "text/plain", bytes: Buffer.from("step one") }, { name: "logo.png", type: "image/png", bytes: Buffer.from("logo"), cid: "<logo@outlook>" }],
});
const refusal = (pattern: RegExp) => ({ code: "unsupported", message: new RegExp(`^This Outlook \\.msg file cannot be opened in place: ${pattern.source} Download it to open it in Outlook\\.$`) });

test("an Outlook .msg is read into its people, date, text, HTML and files", async () => {
  const read = await readMsg(await sample());
  assert.equal(read.from, "dan@outlook.example");
  assert.deepEqual([read.to, read.cc], [["ada@openworkspace.test", "grace@openworkspace.test"], ["erin@outlook.example"]]);
  assert.equal(read.subject, "Quarterly plan");
  assert.equal(read.date, Date.parse("2026-11-20T10:00:00Z"));
  assert.equal(read.text, "Line one\nLine two");
  assert.equal(read.html, "<p>Hello <img src=\"cid:logo@outlook\"></p>");
  assert.deepEqual(read.files.map((file) => [file.name, file.type, Buffer.from(file.bytes).toString(), file.cid ?? "", file.inline ?? false]), [
    ["notes.txt", "text/plain", "step one", "", false], ["logo.png", "image/png", "logo", "logo@outlook", true],
  ]);
});

test("a .msg without a date, HTML or files reads as text alone", async () => {
  const read = await readMsg(await writeMsg({ subject: "", from: { address: "dan@outlook.example" }, text: "Only text." }));
  assert.deepEqual([read.subject, read.date, read.html, read.text, read.files, read.to], ["", undefined, undefined, "Only text.", [], []]);
});

test("a file that is not a compound file, a damaged one and a truncated one are refused with why", async () => {
  await assert.rejects(readMsg(Buffer.from("From: someone\r\n\r\nnot an Outlook file".padEnd(600, "."))), refusal(/it is not an Outlook message, since it is not a compound file\./));
  await assert.rejects(readMsg(Uint8Array.from([...SIGNATURE, 1, 2, 3])), refusal(/it is not an Outlook message, since it is not a compound file\./));
  const noise = Uint8Array.from({ length: 4096 }, (_, index) => index < 8 ? SIGNATURE[index] : (index * 7919) & 255);
  await assert.rejects(readMsg(noise), refusal(/it is damaged, and its compound file cannot be read\./));
  const whole = await sample();
  await assert.rejects(readMsg(whole.slice(0, 2048)), refusal(/it is damaged, and its compound file cannot be read\./));
});

test("a part that says it holds more than the file is refused before anything is read", async () => {
  const bytes = Uint8Array.from(await sample());
  const view = new DataView(bytes.buffer);
  // MS-CFB: the directory's first sector is named at offset 48; each entry is 128 bytes, its kind at 66, its size at 120.
  const directory = (view.getInt32(48, true) + 1) * 512;
  for (let entry = 1; entry < 4; entry += 1) if (bytes[directory + entry * 128 + 66] === 2) view.setUint32(directory + entry * 128 + 120, 0x7ff00000, true);
  await assert.rejects(readMsg(bytes), refusal(/a part says it holds more than the whole file\./));
});

test("a .msg larger than a message may carry, or slower to read than allowed, is refused and the server goes on", async () => {
  const bytes = await sample();
  await assert.rejects(readMsg(bytes, { limit: 1024 }), refusal(/it is larger than 1024 bytes\./));
  await assert.rejects(readMsg(bytes, { timeoutMs: 1 }), refusal(/reading it took longer than the workspace allows\./));
  // The worker that was stopped took nothing with it: the next file reads.
  assert.equal((await readMsg(bytes)).subject, "Quarterly plan");
});
