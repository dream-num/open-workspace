import assert from "node:assert/strict";
import { test } from "node:test";
import { compressRtf, writeMsg } from "./msg-fixture.ts";
import { readMsg } from "./msg.ts";
import { decompressRtf, RtfError, rtfBody, rtfCrc } from "./rtf.ts";

/*
 * An Outlook body kept only as compressed RTF (E4; MAIL-040): decompressed by [MS-OXRTFCP] with its checksum and
 * limits, then the HTML or text it encapsulates read by [MS-OXRTFEX], or its own text runs. The first two streams are
 * the specification's own examples (section 4); the rest are written here.
 */

const hex = (value: string) => Uint8Array.from(value.trim().split(/\s+/).map((byte) => Number.parseInt(byte, 16)));
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const body = (rtf: string) => rtfBody(Buffer.from(rtf, "latin1"));

test("[MS-OXRTFCP] 4.1 and 4.2: the specification's examples decompress, with their checksums", () => {
  const simple = hex("2d 00 00 00 2b 00 00 00 4c 5a 46 75 f1 c5 c7 a7 03 00 0a 00 72 63 70 67 31 32 35 42 32 0a f3 20 68 65 6c 09 00 20 62 77 05 b0 6c 64 7d 0a 80 0f a0");
  assert.equal(rtfCrc(simple.subarray(16)), 0xa7c7c5f1);
  assert.equal(latin1(decompressRtf(simple)), "{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n");
  // A reference that runs past the position being written repeats what it has just written.
  const crossing = hex("1a 00 00 00 1c 00 00 00 4c 5a 46 75 e2 d4 4b 51 41 00 04 20 57 58 59 5a 0d 6e 7d 01 0e b0");
  assert.equal(latin1(decompressRtf(crossing)), "{\\rtf1 WXYZWXYZWXYZWXYZWXYZ}");
  assert.deepEqual(body(latin1(decompressRtf(simple))), { kind: "text", content: "hello world" });
});

test("a stored stream, and one written here, read back as they were written", () => {
  const rtf = "{\\rtf1\\ansi Stored as it is.}";
  assert.equal(latin1(decompressRtf(compressRtf(rtf, { stored: true }))), rtf);
  const long = `{\\rtf1\\ansi ${"0123456789".repeat(60)}}`;
  assert.equal(latin1(decompressRtf(compressRtf(long))), long);
});

test("a damaged, short, oversized or unknown stream is refused with why", () => {
  const rtf = "{\\rtf1\\ansi Hello.}";
  assert.throws(() => decompressRtf(compressRtf(rtf, { crc: 1 })), (error: Error) => error instanceof RtfError && /checksum does not match/.test(error.message));
  assert.throws(() => decompressRtf(Uint8Array.from([1, 2, 3])), /shorter than its header/);
  const whole = compressRtf(rtf);
  assert.throws(() => decompressRtf(whole.slice(0, whole.byteLength - 4)), /says it holds more than it does/);
  assert.throws(() => decompressRtf(compressRtf(rtf), 4), /larger than the workspace reads/);
  const other = Uint8Array.from(whole);
  other.set([0x41, 0x42, 0x43, 0x44], 8);
  assert.throws(() => decompressRtf(other), /a form of RTF the workspace does not read/);
  assert.throws(() => body("<html>not RTF</html>"), /not RTF/);
  assert.throws(() => body(`{\\rtf1 ${"{".repeat(300)}`), /nests deeper/);
});

test("[MS-OXRTFEX]: encapsulated HTML comes out as it was, without the RTF that only an RTF reader draws", () => {
  const rtf = [
    "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\fbidis \\deff0{\\fonttbl{\\f0\\fswiss Arial;}{\\f1\\fmodern Courier New;}{\\f2\\fnil\\fcharset134 SimSun;}}",
    "{\\colortbl\\red0\\green0\\blue0;}",
    "{\\*\\htmltag19 <html>}{\\*\\htmltag34 <head>}{\\*\\htmltag161 <title>}Plan{\\*\\htmltag169 </title>}{\\*\\htmltag41 </head>}",
    "{\\*\\htmltag50 <body>}\\htmlrtf {\\f0\\fs20 \\htmlrtf0 ",
    "{\\*\\htmltag64 <p>}\\htmlrtf {\\htmlrtf0 Caf\\'e9 \\{ok\\} \\u8364?5 \\f2\\'d6\\'d0\\'ce\\'c4",
    "{\\*\\mhtmltag84 <img src=\"cid:logo@outlook\">}{\\*\\htmltag84 <img src=\"logo.png\">}",
    // The group ends, and the \\htmlrtf it was opened under is turned off again, as Outlook writes it.
    "\\htmlrtf\\par only for RTF readers\\htmlrtf0 }\\htmlrtf0 {\\*\\htmltag72 </p>}\\par",
    "{\\*\\htmltag0 <a href=\"https://example.com/?a=1&amp;b=2\">}link{\\*\\htmltag0 </a>}\\tab x",
    "{\\*\\htmltag58 </body>}{\\*\\htmltag27 </html>}}",
  ].join("\r\n");
  const read = body(rtf);
  assert.equal(read.kind, "html");
  assert.equal(read.content,
    "<html><head><title>Plan</title></head><body><p>Café {ok} €5 中文<img src=\"logo.png\"></p>\r\n<a href=\"https://example.com/?a=1&amp;b=2\">link</a>\tx</body></html>");
});

test("[MS-OXRTFEX]: encapsulated text, and plain RTF read as its text runs", () => {
  const encapsulated = "{\\rtf1\\ansi\\fromtext \\deff0{\\fonttbl{\\f0 Arial;}}\\htmlrtf{\\b\\htmlrtf0 Line one\\par Line two\\htmlrtf}\\htmlrtf0}";
  assert.deepEqual(body(encapsulated), { kind: "text", content: "Line one\nLine two" });
  const plain = [
    "{\\rtf1\\ansi\\ansicpg1251\\deff0{\\fonttbl{\\f0\\fswiss Arial;}}{\\*\\generator Writer;}{\\info{\\title Secret title}}",
    "{\\stylesheet{\\s0 Normal;}}\\pard\\plain\\f0 \\b Hello\\b0, \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2\\par",
    "{\\field{\\*\\fldinst HYPERLINK \"https://hidden.example\"}{\\fldrslt shown link}}\\line",
    "{\\pict\\pngblip 89504e47}\\bin4 {}{}\\uc2\\u8212\\'97\\'97 end\\emdash\\~x}",
  ].join("\r\n");
  assert.deepEqual(body(plain), { kind: "text", content: "Hello, Привет\nshown link\n— end— x" });
});

test("an .msg whose only body is compressed RTF is read from it, in the worker, and a damaged one says why", async () => {
  const html = "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 {\\*\\htmltag64 <p>}Hello from {\\*\\htmltag0 <b>}Outlook{\\*\\htmltag0 </b>}<img src=\"https://tracker.example/p.gif\">{\\*\\htmltag72 </p>}}";
  const read = await readMsg(await writeMsg({ subject: "RTF only", from: { address: "dan@outlook.example" }, rtf: compressRtf(html) }));
  assert.equal(read.html, "<p>Hello from <b>Outlook</b><img src=\"https://tracker.example/p.gif\"></p>");
  assert.equal(read.text, "Hello from Outlook");

  const plain = await readMsg(await writeMsg({ subject: "Plain RTF", from: { address: "dan@outlook.example" }, rtf: compressRtf("{\\rtf1\\ansi Only RTF\\par here.}") }));
  assert.deepEqual([plain.text, plain.html], ["Only RTF\nhere.", undefined]);

  // Text kept beside the RTF is the text; the HTML encapsulated in the RTF is the HTML.
  const both = await readMsg(await writeMsg({ subject: "Both", from: { address: "dan@outlook.example" }, text: "Plain text.", rtf: compressRtf(html) }));
  assert.deepEqual([both.text, both.html?.startsWith("<p>Hello")], ["Plain text.", true]);
  // A damaged RTF beside text is passed over; alone, the message is refused with why.
  const beside = await readMsg(await writeMsg({ subject: "Beside", from: { address: "dan@outlook.example" }, text: "Plain text.", rtf: compressRtf(html, { crc: 7 }) }));
  assert.deepEqual([beside.text, beside.html], ["Plain text.", undefined]);
  await assert.rejects(readMsg(await writeMsg({ subject: "Damaged", from: { address: "dan@outlook.example" }, rtf: compressRtf(html, { crc: 7 }) })), {
    code: "unsupported", message: /cannot be opened in place: its body, kept as compressed RTF, is damaged: its checksum does not match\./,
  });
});
