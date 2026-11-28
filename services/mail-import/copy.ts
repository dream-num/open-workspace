import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { deliverArchive, verifiedDestination, type Progress } from "./verified-export.ts";
import { isIP } from "node:net";
import { createInterface } from "node:readline";
import { ImportSourceError, withImportIdentities } from "@open-workspace/mail-server/import-identities";
import { withExportArchive } from "./export-archive.ts";

type Source = {
  server: { host: string; port: number; security: "tls" | "starttls" | "none" };
  user: string;
} & ({ password: string; token?: never } | { token: string; password?: never });
interface Target { url: string; account: string; user: string; password: string }
interface Counts { created: number; fetched: number; updated: number; deleted: number; skipped: number; failed: number }

const loopback = (host: string) => ["127.0.0.1", "::1", "[::1]"].includes(host);

/** Only documented count lines leave the process. Errors and verbose upstream output can contain private mail. */
async function vandelay(binary: string, args: string[], login: { password: string } | { token: string }, signal?: AbortSignal) {
  const child = spawn(binary, args, { env: { PATH: process.env.PATH, ...("token" in login ? { VANDELAY_TOKEN: login.token } : { VANDELAY_PASSWORD: login.password }) }, stdio: ["ignore", "pipe", "pipe"] });
  const stopped = once(child, "close");
  let kill: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    child.kill("SIGTERM");
    kill = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); }, 5000);
    kill.unref();
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const counts = new Map<string, Counts>();
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      const match = /^(mailbox|email): created=(\d+) fetched=(\d+) updated=(\d+) deleted=(\d+) skipped=(\d+) failed=(\d+)$/i.exec(line);
      if (match) {
        const [created, fetched, updated, deleted, skipped, failed] = match.slice(2).map(Number);
        counts.set(match[1].toLowerCase(), { created, fetched, updated, deleted, skipped, failed });
      }
    });
  }
  try {
    const [code] = await stopped;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`Vandelay ${args[0]} stopped (exit ${code}). The private archive is available for resumption.`);
    return counts;
  } finally { clearTimeout(kill); signal?.removeEventListener("abort", cancel); }
}

/** Copy one standard IMAP account using a pinned binary and a private, per-job working directory supplied by the caller. */
export async function copyMailbox(options: {
  binary: string; archive: string; source: Source; target: Target; signal?: AbortSignal;
  /** Import only these IMAP folder patterns, for a staged migration. */
  include?: string[];
  /** Reconcile against the actual target independently of Message-ID and retain a private receipt for each source UID. */
  verified?: { retryOnly?: boolean; progress?(state: Progress): void };
}) {
  const { binary, archive, source, target, signal } = options;
  const { host, port, security } = source.server;
  let targetUrl: URL;
  try { targetUrl = new URL(target.url); } catch { throw new Error("Use a valid JMAP session URL."); }
  if (targetUrl.username || targetUrl.password || targetUrl.search || targetUrl.hash) {
    throw new Error("Supply the JMAP credential separately from its URL.");
  }
  const hostname = host.replace(/^\[([^\]]+)\]$/, "$1");
  if ((!isIP(hostname) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Supply the IMAP host, port and credential separately.");
  }
  if (targetUrl.protocol !== "https:" && !(targetUrl.protocol === "http:" && loopback(targetUrl.hostname))) {
    throw new Error("The JMAP target requires HTTPS outside the loopback interface.");
  }
  if (security === "none" && !loopback(host)) throw new Error("The IMAP source requires TLS outside the loopback interface.");
  const sourceHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `${security === "tls" ? "imaps" : "imap"}://${sourceHost}:${port}`;
  const secret = source.token ? { token: source.token } : source.password!;
  const auth = typeof secret === "string" ? ["--auth-basic", source.user] : ["--auth-bearer", "--auth-user", source.user];
  const reads = await vandelay(binary, [
    "import", "imap", archive, "--url", url, ...auth, "--threads", "1",
    ...(security === "none" ? ["--allow-cleartext"] : []), ...(options.include ?? []).flatMap((folder) => ["--include", folder]),
  ], source, signal).catch(async (error: unknown) => {
    signal?.throwIfAborted();
    // The native tool gives a private text diagnostic. Test the same sign-in through the typed IMAP client
    // to distinguish revoked credentials from connectivity without retaining or returning that diagnostic.
    if (options.verified) {
      await withImportIdentities(source.server, source.user, secret, async () => {});
      if ((error as NodeJS.ErrnoException)?.code !== "ENOSPC") throw new ImportSourceError("source_unavailable");
    }
    throw error;
  });
  signal?.throwIfAborted();
  let progress: Progress | undefined;
  const targetSession = options.verified ? await verifiedDestination(target, signal) : undefined;
  const writes = await withImportIdentities(source.server, source.user, secret, (identify, count) =>
    withExportArchive(archive, identify, async (snapshot) => {
      const result = await vandelay(binary, [
      "export", snapshot, "--url", target.url, "--account-id", target.account, "--auth-basic", target.user, "--objects", options.verified ? "Mailbox" : "Mailbox,Email", "--threads", "1",
      ], target, signal);
      if (targetSession) progress = await deliverArchive({ snapshot, receipts: join(dirname(archive), "receipts.sqlite"), target: targetSession, count,
        signal, retryOnly: options.verified?.retryOnly, progress: options.verified?.progress });
      return result;
    }));
  return { read: Object.fromEntries(reads), written: Object.fromEntries(writes), ...(progress && { progress }) };
}
