import assert from "node:assert/strict";
import { test } from "node:test";
import { copyMailbox } from "./copy.ts";

test("credential-bearing endpoints are refused before starting a copy and their secrets are kept out of the error", async () => {
  const options = { binary: "/invalid/never-run", archive: "/invalid/never-created", source: { server: { host: "imap.example.test", port: 993, security: "tls" as const },
    user: "alice", password: "unused" }, target: { url: "https://target.example.test", user: "bob", password: "unused", account: "bob" } };
  for (const suffix of ["hidden@example.test", "bob:hidden@example.test", "example.test?token=hidden", "example.test#hidden"]) {
    await assert.rejects(copyMailbox({ ...options, target: { ...options.target, url: "https://" + suffix } }), { message: "Supply the JMAP credential separately from its URL." });
  }
  await assert.rejects(copyMailbox({ ...options, source: { ...options.source, server: { ...options.source.server, host: "alice:hidden@example.test" } } }),
    { message: "Supply the IMAP host, port and credential separately." });
});
