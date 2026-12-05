import assert from "node:assert/strict";
import { test } from "node:test";
import { appendLegalSignatureHtml, EICAR_TEST_SIGNATURE } from "@open-workspace/mail-contracts";
import { scanForMalware } from "./security.ts";

test("scanForMalware blocks executable extensions with trailing dots, spaces, or NUL bytes", () => {
  const policy = { virusScanEnabled: true, blockExecutableAttachments: true };
  for (const name of ["payload.exe.", "payload.exe   ", "payload.exe\u0000.txt", "payload.exe.\u0000.pdf", "run.VBS.. "]) {
    const result = scanForMalware({ attachments: [{ name, bytes: new Uint8Array([1, 2, 3]) }] }, policy);
    assert.equal(result.clean, false, `Expected ${JSON.stringify(name)} to be blocked`);
    assert.equal(result.code, "EXECUTABLE_ATTACHMENT_BLOCKED");
  }
  const safe = scanForMalware({ attachments: [{ name: "report.pdf", bytes: new Uint8Array([1, 2, 3]) }] }, policy);
  assert.equal(safe.clean, true);
  const infected = scanForMalware({ attachments: [{ name: "clean.txt", bytes: Buffer.from(EICAR_TEST_SIGNATURE, "utf8") }] }, policy);
  assert.equal(infected.clean, false);
  assert.equal(infected.code, "INFECTED_ATTACHMENT");
});

test("appendLegalSignatureHtml resists caller-supplied comment or hidden-div marker spoofing and escapes quotes", () => {
  const footer = `Notice "Acme" & 'Partners' <2026>`;
  // Spoofed inside an HTML comment: must still append the canonical visible footer block.
  const commentSpoof = `<html><body><p>Hi</p><!-- <div data-ow-legal-signature="1">${footer}</div> --></body></html>`;
  const withComment = appendLegalSignatureHtml(commentSpoof, footer);
  assert.ok(withComment.includes(`<hr><div data-ow-legal-signature="1" style="color:#5e5e5e;font-size:12px;margin-top:12px">Notice &quot;Acme&quot; &amp; &#39;Partners&#39; &lt;2026&gt;</div></body>`), withComment);

  // Spoofed inside a hidden div: must still append the canonical visible footer block at the end.
  const hiddenSpoof = `<html><body><div style="display:none" data-ow-legal-signature="1">Notice &quot;Acme&quot; &amp; &#39;Partners&#39; &lt;2026&gt;</div><p>Body</p></body></html>`;
  const withHidden = appendLegalSignatureHtml(hiddenSpoof, footer);
  assert.ok(withHidden.includes(`data-ow-untrusted-signature="0"`), withHidden);
  assert.ok(withHidden.endsWith(`<hr><div data-ow-legal-signature="1" style="color:#5e5e5e;font-size:12px;margin-top:12px">Notice &quot;Acme&quot; &amp; &#39;Partners&#39; &lt;2026&gt;</div></body></html>`), withHidden);

  // Idempotent when called a second time on already-signed output.
  assert.equal(appendLegalSignatureHtml(withHidden, footer), withHidden);
});
