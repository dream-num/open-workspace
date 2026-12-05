import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { Server as HttpsServer } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { createSecureContext, rootCertificates } from "node:tls";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startGateway, type Gateway } from "../cluster/gateway.ts";
import type { Config } from "../config.ts";
import type { Sealer } from "../config/sealer.ts";
import { lanTrustArtifact, openLanEnrollment, type EnrollmentFormat } from "./enrollment.ts";
import { readLanAddress, readLanInfo } from "./lan.ts";
import { issueDnsCertificate, privateFile, type DnsProfile } from "./acme.ts";

type Profile = DnsProfile & { version: number };
type Active = { domain: string; port: number; pem: string; previousOrigin?: string };
type Report = { at: string; operation: "staging" | "production"; result: string };
export type PublicHttpsInput = Omit<DnsProfile, "credential"> & { credential?: string; version: number };
const day = 86_400_000;
const empty = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function conflict(message: string): never { throw new WorkspaceError("conflict", message); }
function invalid(message: string): never { throw new WorkspaceError("invalid_input", message); }

export function checkedCertificate(pem: string, domain: string, now: number, roots?: readonly string[]) {
  const chain = (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []).map(text => new X509Certificate(text));
  const leaf = chain[0];
  const valid = (cert: X509Certificate) => now >= Date.parse(cert.validFrom) && now < Date.parse(cert.validTo);
  const signed = (cert: X509Certificate, issuer: X509Certificate) => issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
  if (!leaf || leaf.ca || !leaf.checkHost(domain, { subject: "never", wildcards: false }) || !leaf.checkPrivateKey(createPrivateKey(pem)) ||
      chain.some((cert, index) => !valid(cert) || index > 0 && !signed(chain[index - 1], cert))) throw new Error("invalidCertificate");
  if (roots) {
    const last = chain[chain.length - 1];
    if (!roots.some(root => {
      const anchor = new X509Certificate(root);
      return valid(anchor) && (last.fingerprint256 === anchor.fingerprint256 || signed(last, anchor));
    })) throw new Error("invalidCertificate");
  }
  createSecureContext({ cert: pem, key: pem });
  return { fingerprint: leaf.fingerprint256, expiresAt: new Date(leaf.validTo).toISOString() };
}

function supportedHost(config: Config) {
  return !config.node && config.worker !== "only" && (config.auth === "accounts" || config.auth === "oidc") && config.host === "127.0.0.1" &&
    config.port > 0 && config.roles.includes("api") && config.roles.includes("collab");
}
const httpsOrigin = (domain: string, port: number) => new URL("https://" + domain + ":" + port).origin;

/** Apply the operator-confirmed origin before identity, MCP and WebSockets bind their allowed origin. A later host override wins. */
export async function publicOriginForStartup(config: Config, keys: Sealer, roots: readonly string[] = rootCertificates) {
  if (!supportedHost(config)) return config;
  const dir = join(config.data, "public-https");
  try {
    const profile = JSON.parse(keys.open(await readFile(join(dir, "profile"), "utf8"))) as Profile;
    if (!profile.domain) return config;
    const active = JSON.parse(keys.open(await readFile(join(dir, "active"), "utf8"))) as Active | null;
    if (!active) return config;
    const origin = httpsOrigin(active.domain, active.port), given = config.url && new URL(config.url).origin;
    if (given !== active.previousOrigin && given !== origin) return config;
    checkedCertificate(active.pem, active.domain, Date.now(), roots);
    return { ...config, url: origin, variables: { ...config.variables, WORKSPACE_URL: origin } };
  } catch { return config; }
}

/** Managed public TLS is a second listener in front of the authenticated loopback installation. */
export function publicHttps(config: Config, keys: Sealer, issuer = issueDnsCertificate, roots: readonly string[] = rootCertificates, now: () => number = Date.now) {
  const dir = join(config.data, "public-https");
  const supported = supportedHost(config);
  let profile: Profile | undefined, active: Active | undefined, report: Report | undefined;
  let listener: Gateway | undefined, serving: ReturnType<typeof checkedCertificate> | undefined;
  let job: Promise<void> | undefined, mutation = false, closed = false, startupFailure = false;
  let lastProductionAttempt = 0;
  let operation: Report["operation"] | undefined, timer: ReturnType<typeof setInterval> | undefined;
  let lan: { ip: string; fingerprint: string } | undefined;
  const stop = new AbortController();
  let transfer: Awaited<ReturnType<typeof openLanEnrollment>> | undefined, enrolling = false;
  async function read<T>(name: string, sealed = false) {
    try {
      const value = await readFile(join(dir, name), "utf8");
      return JSON.parse(sealed ? keys.open(value) : value) as T;
    } catch (error) { if (!empty(error)) throw error; }
  }
  async function write(name: string, value: unknown, sealed = false) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const text = JSON.stringify(value);
    await privateFile(join(dir, name), sealed ? keys.seal(text) : text);
  }
  function view() {
    return { supported, version: profile?.version ?? 0, configured: Boolean(profile?.domain), busy: operation ?? "", startupFailure,
      ...(profile?.domain && { domain: profile.domain, email: profile.email, provider: profile.provider, port: profile.port, account: profile.account, credentialSet: Boolean(profile.credential) }),
      ...(active && serving && { serving: { domain: active.domain, port: active.port, ...serving, restartNeeded: !config.url || new URL(config.url).origin !== httpsOrigin(active.domain, active.port) } }),
      ...(lan && { lan }), ...(report && { report }) };
  }
  function available() {
    if (!supported) invalid("Managed public HTTPS needs an account-based, single-machine API and collaboration server on loopback with a fixed port.");
    if (closed || job || mutation) conflict("A certificate operation is in progress. Refresh its status.");
    if (startupFailure && !profile) conflict("Check the installation's stored HTTPS settings and encryption key before changing them.");
  }
  async function publish(next: Active, persist: boolean) {
    const details = checkedCertificate(next.pem, next.domain, now(), roots);
    const reuse = listener && active?.port === next.port;
    const backend = { node: "local", name: "local", address: "127.0.0.1:" + config.port };
    const gateway = reuse ? listener! : await startGateway({ routes: async () => ({ api: [backend], collab: [backend] }), tls: { bundle: Buffer.from(next.pem) } });
    try {
      if (!(gateway.server instanceof HttpsServer)) throw new Error("listenerFailed");
      if (!reuse) await gateway.listen(next.port, "0.0.0.0");
      if (persist) await write("active", next, true);
      if (reuse) gateway.server.setSecureContext({ cert: next.pem, key: next.pem });
    } catch {
      if (!reuse) await gateway.close(0);
      throw new Error("listenerFailed");
    }
    const old = listener;
    listener = gateway; active = next; serving = details; startupFailure = false;
    if (old && old !== gateway) await old.close(0);
  }
  async function perform(selected: Profile, kind: Report["operation"]) {
    let result = "ok";
    try {
      const pem = await issuer(dir, selected, kind === "staging", stop.signal);
      stop.signal.throwIfAborted();
      if (kind === "staging") checkedCertificate(pem, selected.domain, now());
      else await publish({ domain: selected.domain, port: selected.port, pem, previousOrigin: active ? active.previousOrigin : config.url && new URL(config.url).origin }, true);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      result = ["unsupportedHost", "clientUnavailable", "challengeFailed", "listenerFailed"].includes(reason) ? reason : "invalidCertificate";
    }
    if (closed) return;
    report = { at: new Date(now()).toISOString(), operation: kind, result };
    if (kind === "production") lastProductionAttempt = Date.parse(report.at);
    try { await write("report", { ...report, lastProductionAttempt }); } catch { startupFailure = true; }
  }
  function launch(kind: Report["operation"]) {
    if (!profile?.domain) invalid("Save the certificate settings first.");
    operation = kind;
    job = perform(profile!, kind).finally(() => { job = undefined; operation = undefined; });
  }
  function checkRenewal() {
    if (!closed && !mutation && !job && profile?.domain && active?.domain === profile.domain && active.port === profile.port &&
        (!serving || Date.parse(serving.expiresAt) - now() <= 30 * day) &&
        now() - lastProductionAttempt >= day / 2) launch("production");
  }
  function schedule() {
    if (timer || closed) return;
    timer = setInterval(checkRenewal, day / 2); timer.unref();
  }
  return {
    view,
    async status() {
      lan = await readLanInfo(config.data);
      return view();
    },
    async start() {
      lan = await readLanInfo(config.data);
      if (!supported) return;
      try {
        profile = await read<Profile>("profile", true);
        const saved = await read<Report & { lastProductionAttempt: number }>("report");
        if (saved) { const { lastProductionAttempt: previous, ...last } = saved; report = last; lastProductionAttempt = previous ?? 0; }
        active = await read<Active>("active", true);
        if (profile?.domain && active) await publish(active, false);
      } catch { startupFailure = true; }
      if (profile?.domain) { schedule(); checkRenewal(); }
    },
    async save(input: PublicHttpsInput) {
      available();
      if (input.version !== (profile?.version ?? 0)) conflict("Certificate settings changed. Refresh and try again.");
      const domain = input.domain.trim().toLowerCase(), email = input.email.trim(), account = input.account.trim();
      const labels = domain.split(".");
      if (isIP(domain) || domain.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
          !/^[a-z][a-z0-9-]+$/.test(labels.at(-1)!)) invalid("Enter one fully qualified public DNS name.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) invalid("Enter the email for the ACME account.");
      if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535 || input.port === config.port) invalid("Choose a free TCP port separate from the backend port.");
      if (!["cloudflare", "alidns"].includes(input.provider) || input.provider === "alidns" && !account) invalid("Supply the DNS provider account identifier.");
      const credential = input.credential?.trim() || (profile?.domain === domain && profile.provider === input.provider && profile.account === account ? profile.credential : "");
      if (!credential) invalid("Supply a DNS credential for this domain and provider.");
      const next = { domain, email, provider: input.provider, account, port: input.port, credential, version: input.version + 1 };
      mutation = true;
      try { await write("profile", next, true); profile = next; schedule(); return view(); }
      finally { mutation = false; }
    },
    run(version: number, kind: Report["operation"]) {
      available();
      if (version !== profile?.version) conflict("Certificate settings changed. Refresh and try again.");
      launch(kind); return view();
    },
    async disable(version: number) {
      available();
      if (version !== profile?.version) conflict("Certificate settings changed. Refresh and try again.");
      mutation = true;
      try {
        const removed: Profile = { domain: "", account: "", credential: "", email: "", port: 8443, provider: "cloudflare", version: version + 1 };
        await write("profile", removed, true); profile = removed;
        if (timer) clearInterval(timer); timer = undefined;
        const previous = listener; listener = undefined; active = undefined; serving = undefined;
        void previous?.close(config.drainMs);
        await write("active", null, true); startupFailure = false;
        return view();
      } finally { mutation = false; }
    },
    async enrollment(format: EnrollmentFormat) {
      if (!supported) invalid("Device enrollment requires the account-based single-machine installation.");
      if (enrolling || closed) conflict("A device enrollment request is in progress.");
      enrolling = true;
      try {
        let ip: string;
        try { ip = await readLanAddress(config.data); }
        catch { invalid("Enroll the installation's private IPv4 address with open-workspace https init first."); }
        const next = await openLanEnrollment(config.data, ip!, format);
        lan = { ip: ip!, fingerprint: next.fingerprint };
        if (closed) { next.server.close(); conflict("The installation is shutting down."); }
        transfer?.server.close(); transfer = next;
        const lifetime = 5 * 60_000;
        const expiry = setTimeout(() => next.server.close(), lifetime); expiry.unref();
        next.server.once("close", () => { clearTimeout(expiry); if (transfer === next) transfer = undefined; });
        return { url: next.url, fingerprint: next.fingerprint, expiresAt: new Date(Date.now() + lifetime).toISOString() };
      } finally { enrolling = false; }
    },
    async trustArtifact(format: EnrollmentFormat) {
      if (!supported) invalid("Device trust downloads require the account-based single-machine installation.");
      let ip: string;
      try { ip = await readLanAddress(config.data); }
      catch { invalid("Enroll the installation's private IPv4 address with open-workspace https init first."); }
      const artifact = await lanTrustArtifact(config.data, ip!, format);
      lan = { ip: artifact.ip, fingerprint: artifact.fingerprint };
      return artifact;
    },
    async close() {
      closed = true; stop.abort(); transfer?.server.close();
      if (timer) clearInterval(timer);
      await job; await listener?.close(0);
    },
  };
}
