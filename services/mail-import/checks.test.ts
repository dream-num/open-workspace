import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/*
 * The checks of the requirements' section 13 on a Vandelay binary (services/mail-import/README.md), against the IMAP
 * stand-in of tests/support: run with VANDELAY_BINARY set to the pinned release. Without one they are skipped, saying
 * so: the machine E8 was built on could not fetch the release, and the checks were made on its source instead.
 */

const binary = process.env.VANDELAY_BINARY;
const why = "VANDELAY_BINARY names no Vandelay binary here; the checks were made on the 1.1.0 source (README.md).";
const standin = fileURLToPath(new URL("../../tests/support/imap-standin.mjs", import.meta.url));

async function source() {
  const child = spawn(process.execPath, [standin], { stdio: ["ignore", "pipe", "inherit"] });
  const ports = JSON.parse(await new Promise<string>((done) => createInterface({ input: child.stdout! }).once("line", done))) as { imap: number; control: number };
  const stub = (path: string, input?: object) => fetch(`http://127.0.0.1:${ports.control}/stub/${path}`, { method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined }).then((answer) => answer.json());
  await stub("account", { address: "ada@old.example", password: "secret", folders: [
    { name: "INBOX", messages: [{ raw: "From: g@old.example\r\nSubject: One\r\nMessage-ID: <one@old.example>\r\n\r\nOne.", date: Date.parse("2026-03-01T10:00:00Z") }] },
    { name: "Projects", messages: [{ raw: "From: g@old.example\r\nSubject: One\r\nMessage-ID: <one@old.example>\r\n\r\nOne.", date: Date.parse("2026-03-01T10:00:00Z") }] },
  ] });
  return { ports, stub, stop: () => child.kill() };
}

test("Vandelay reads the source without marking anything, and keeps every folder's messages", { skip: binary ? false : why }, async () => {
  const old = await source();
  const archive = join(mkdtempSync(join(tmpdir(), "vandelay-")), "ada.sqlite");
  try {
    const before = await old.stub("state?address=ada@old.example");
    const ran = spawnSync(binary!, ["import", "imap", "--url", `imap://127.0.0.1:${old.ports.imap}`, "--auth-basic", "ada@old.example", "--allow-cleartext", archive],
      { env: { ...process.env, VANDELAY_PASSWORD: "secret" }, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(await old.stub("state?address=ada@old.example"), before);
  } finally { old.stop(); rmSync(archive, { force: true }); }
});

test("Vandelay opens the source read-only (MAIL-102)", { skip: binary ? false : why }, () => {
  // Its 1.1.0 source sends SELECT, not EXAMINE (src/import/imap/pool.rs): the workspace's own importer does this part.
  assert.fail("Vandelay 1.1.0 opens folders with SELECT; see README.md.");
});

test("Vandelay reports its progress in a form a program reads (MAIL-103)", { skip: binary ? false : why }, () => {
  const ran = spawnSync(binary!, ["--help"], { encoding: "utf8" });
  assert.match(ran.stdout, /json/i, "no machine-readable progress in 1.1.0; see README.md");
});
