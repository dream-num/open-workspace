import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

interface DeliverabilityDnsRecord {
  purpose: string;
  required: boolean;
  host: string;
  type: string;
  priority?: number;
  value: string;
  note?: string;
}
interface DeliverabilityRecordsAnswer {
  domain: string;
  mailHost?: string;
  domainVerified: boolean;
  onMailServer: boolean;
  records: DeliverabilityDnsRecord[];
}
interface DeliverabilityCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  required: boolean;
  summary: string;
  detail?: string;
  remediation?: string;
}
interface DeliverabilityReport {
  domain: string;
  checkedAt: number;
  mailHost?: string;
  domainVerified: boolean;
  onMailServer: boolean;
  status: "pass" | "warn" | "fail";
  score: number;
  warnings: string[];
  checks: DeliverabilityCheck[];
  records: DeliverabilityDnsRecord[];
}
interface DeliverabilityTestSendOutcome {
  ok: boolean;
  from: string;
  to: string;
  domain: string;
  route: "native" | "gateway";
  messageId: string;
  submission?: string;
  envId?: string;
  detail: string;
  preflightStatus?: "pass" | "warn" | "fail";
  preflightWarnings: string[];
}

/*
 * BP42 Mail deliverability end-to-end API contract (DLV-AT-01) across BOTH SQLite and PostgreSQL,
 * over HTTP and MCP, using deterministic injected fake DNS responses via mailfixture (zero live DNS)
 * plus local native mail and loopback SMTP gateway stand-ins.
 */

const SECRET = "bp42-mail-deliverability-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const RSA_2048_PUB = Buffer.alloc(270, 0x35).toString("base64");

async function launchNativeMail(context: TestContext) {
  const child = spawn(process.execPath, [standIn], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface CapturedSmtp { from: string; to: string[]; data: string }

async function launchSmtpGateway(context: TestContext) {
  const received: CapturedSmtp[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    let inData = false;
    let current: CapturedSmtp = { from: "", to: [], data: "" };
    socket.write("220 relay.local ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) break;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          received.push(current);
          current = { from: "", to: [], data: "" };
          inData = false;
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) socket.write("250-relay.local\r\n250 OK\r\n");
        else if (upper.startsWith("MAIL FROM:")) { current.from = line.slice(10).trim().replace(/^<|>$/g, ""); socket.write("250 2.1.0 OK\r\n"); }
        else if (upper.startsWith("RCPT TO:")) { current.to.push(line.slice(8).trim().replace(/^<|>$/g, "")); socket.write("250 2.1.5 OK\r\n"); }
        else if (upper === "DATA") { inData = true; socket.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
        else if (upper === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
        else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  context.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port, received };
}

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP42 mail deliverability — live DNS checks, copy-paste records, test send, auth & cross-org isolation over HTTP and MCP`, async (t) => {
    const nativeUrl = await launchNativeMail(t);
    const smtp = await launchSmtpGateway(t);
    const server = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,admin,mail,mailfixture",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });
    const { capability, person } = server;
    t.after(async () => {
      await capability("mailfixture.provider.point", { endpoints: {}, dns: { reset: true } }, ada).catch(() => undefined);
    });

    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");

    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const setSetting = async (key: string, value: unknown, actor: Headers = ada) => {
      const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, actor);
      const own = list.find((s) => s.key === key)?.own;
      await ok("admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 }, actor);
    };

    // Enable MCP administration so admin capabilities are tested over both HTTP and MCP.
    await setSetting("workspace.mcpAdministration", true);
    const adminApp = await server.app("Mail Deliverability Admin CLI", ada, "read write administer");
    const memberApp = await server.app("Mail Deliverability Member CLI", grace, "read write");

    const tool = async <T = Record<string, unknown>>(name: string, input: object = {}, headers: Headers = adminApp.headers) => {
      const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
      const result = answer.body?.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown } | undefined;
      if (!result) return { refused: true, body: answer.body as T };
      const text = result.content.map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { refused: Boolean(result.isError), body: (result.structuredContent ?? parsed) as T };
    };

    // Connect native mail test stand-in for Org A and claim acme.example for Org A.
    await setSetting("mail.native.mode", "test");
    await setSetting("mail.native.url", nativeUrl);
    await setSetting("mail.native.secret", SECRET);
    await ok("organization.domain.add", { domain: "acme.example" }, ada);

    // 1. Authorization: 401 unauthenticated and 403 non-admin member over HTTP & MCP.
    for (const [id, payload] of [
      ["mail.deliverability.records", { domain: "acme.example" }],
      ["mail.deliverability.check", { domain: "acme.example" }],
      ["mail.deliverability.test", { to: "outside@partner.example", domain: "acme.example" }],
    ] as const) {
      const unauth = await capability(id, payload, {});
      assert.equal(unauth.status, 401, `expected 401 unauthenticated on ${id}, got ${unauth.status}`);

      const memberHttp = await capability(id, payload, grace);
      assert.equal(memberHttp.status, 403, `expected 403 non-admin on ${id}, got ${memberHttp.status}`);

      const memberMcp = await tool(id, payload, memberApp.headers);
      assert.equal(memberMcp.refused, true, `expected MCP refusal for non-admin on ${id}`);
    }

    // 2. Domain validation rejects DNS injection and malformed hostnames (400), and unclaimed/internal domains are refused (403).
    for (const bad of ["not-a-domain", "evil.com;cat /etc/passwd", "192.168.1.5", "*.acme.example"]) {
      const res = await capability("mail.deliverability.check", { domain: bad }, ada);
      assert.equal(res.status, 400, `expected 400 for invalid domain "${bad}", got ${res.status}`);
    }
    for (const unowned of ["internal.corp", "unowned.example"]) {
      assert.equal((await capability("mail.deliverability.records", { domain: unowned }, ada)).status, 403, `expected 403 for unowned domain "${unowned}" on records`);
      assert.equal((await capability("mail.deliverability.check", { domain: unowned }, ada)).status, 403, `expected 403 for unowned domain "${unowned}" on check`);
      assert.equal((await capability("mail.deliverability.test", { to: "check@partner.example", domain: unowned }, ada)).status, 403, `expected 403 for unowned domain "${unowned}" on test`);
    }

    // 3. Copy-paste DNS records over HTTP and MCP (including the native mail server's active DKIM key on openworkspace.test).
    const testDomainRecords = await ok<DeliverabilityRecordsAnswer>("mail.deliverability.records", {
      domain: "openworkspace.test",
      mailHost: "mail.openworkspace.test",
      outboundIp: "198.51.101.25",
    });
    assert.equal(testDomainRecords.domain, "openworkspace.test");
    assert.equal(testDomainRecords.onMailServer, true);
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "mx" && r.value === "mail.openworkspace.test"));
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "spf" && r.value.includes("v=spf1")));
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "dkim" && r.value.includes("v=DKIM1")));
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "dmarc" && r.host === "_dmarc.openworkspace.test"));
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "mta_sts" && r.host === "_mta-sts.openworkspace.test"));
    assert.ok(testDomainRecords.records.some((r) => r.purpose === "tls_rpt" && r.host === "_smtp._tls.openworkspace.test"));

    const mcpRecords = await tool<DeliverabilityRecordsAnswer>("mail.deliverability.records", {
      domain: "acme.example",
      mailHost: "mail.acme.example",
    });
    assert.equal(mcpRecords.refused, false);
    assert.equal(mcpRecords.body.domain, "acme.example");
    assert.ok(mcpRecords.body.records.length >= 7);

    // 4. Live DNS checks with deterministic injected fake DNS — passing domain (100/100) over HTTP & MCP.
    const domain = "acme.example";
    const mailHost = "mail.acme.example";
    const ip = "198.51.101.25";
    await ok("mailfixture.provider.point", {
      endpoints: {},
      dns: {
        mx: { [domain]: [{ priority: 10, exchange: mailHost }] },
        a: { [mailHost]: [ip] },
        ptr: { [ip]: [mailHost] },
        txt: {
          [domain]: [`v=spf1 mx a:${mailHost} ip4:${ip} -all`],
          [`default._domainkey.${domain}`]: [`v=DKIM1; k=rsa; p=${RSA_2048_PUB}`],
          [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; adkim=s; aspf=s; pct=100; rua=mailto:dmarc@${domain}`],
          [`_mta-sts.${domain}`]: ["v=STSv1; id=2026120501"],
          [`_smtp._tls.${domain}`]: [`v=TLSRPTv1; rua=mailto:tls@${domain}`],
        },
        mtaStsPolicies: {
          [domain]: `version: STSv1\nmode: enforce\nmx: ${mailHost}\nmax_age: 604800\n`,
        },
      },
    });

    const passHttp = await ok<DeliverabilityReport>("mail.deliverability.check", {
      domain,
      mailHost,
      checkMtaStsPolicy: true,
    });
    assert.equal(passHttp.status, "pass");
    assert.equal(passHttp.score, 100);
    assert.deepEqual(passHttp.warnings, []);
    assert.equal(passHttp.checks.length, 8);
    assert.ok(passHttp.checks.every((check) => check.status === "pass"));

    const passMcp = await tool<DeliverabilityReport>("mail.deliverability.check", { domain, mailHost });
    assert.equal(passMcp.refused, false);
    assert.equal(passMcp.body.status, "pass");
    assert.equal(passMcp.body.score, 100);

    // 5. Failing / warning DNS configuration (multiple SPF records, revoked DKIM, DMARC p=none, missing PTR & MTA-STS).
    await ok("mailfixture.provider.point", {
      endpoints: {},
      dns: {
        mx: { [domain]: [{ priority: 10, exchange: mailHost }] },
        a: { [mailHost]: [ip] },
        ptr: {},
        txt: {
          [domain]: ["v=spf1 mx ~all", "v=spf1 include:_spf.extra.example ~all"],
          [`default._domainkey.${domain}`]: ["v=DKIM1; k=rsa; p="],
          [`_dmarc.${domain}`]: [`v=DMARC1; p=none; rua=mailto:dmarc@${domain}`],
        },
      },
    });

    const failReport = await ok<DeliverabilityReport>("mail.deliverability.check", { domain, mailHost });
    assert.equal(failReport.status, "fail");
    assert.ok(failReport.score < 50, `expected low score, got ${failReport.score}`);
    assert.equal(failReport.checks.find((c) => c.id === "spf")?.status, "fail");
    assert.equal(failReport.checks.find((c) => c.id === "dkim")?.status, "fail");
    assert.equal(failReport.checks.find((c) => c.id === "dmarc")?.status, "warn");
    assert.equal(failReport.checks.find((c) => c.id === "ptr")?.status, "fail");
    assert.equal(failReport.checks.find((c) => c.id === "mta_sts")?.status, "warn");
    assert.equal(failReport.checks.find((c) => c.id === "tls_rpt")?.status, "warn");
    assert.ok(failReport.warnings.length >= 5);

    // 6. Cross-organization domain isolation: Org A claims org-a.example; Org B's owner cannot check or test-send for it (403).
    await ok("organization.domain.add", { domain: "org-a.example" }, ada);
    await server.organization("org-b", "Other Org B");
    const orgBOwner = await person("linus", "owner", "org-b");

    assert.equal((await capability("mail.deliverability.records", { domain: "org-a.example" }, orgBOwner)).status, 403);
    assert.equal((await capability("mail.deliverability.check", { domain: "org-a.example" }, orgBOwner)).status, 403);
    assert.equal((await capability("mail.deliverability.test", { to: "check@partner.example", domain: "org-a.example" }, orgBOwner)).status, 403);

    // 7. Diagnostic test send via native mail stand-in (internal test domain succeeds; outside domain refused cleanly).
    const nativeOk = await ok<DeliverabilityTestSendOutcome>("mail.deliverability.test", {
      to: "bob@openworkspace.test",
      domain: "openworkspace.test",
    });
    assert.equal(nativeOk.ok, true);
    assert.equal(nativeOk.route, "native");
    assert.equal(nativeOk.from, "no-reply@openworkspace.test");
    assert.ok(nativeOk.submission);

    // 8. Diagnostic test send via outgoing SMTP gateway stand-in over both HTTP and MCP.
    await ok("mail.gateway.set", { enabled: true, host: smtp.host, port: smtp.port, security: "none" });
    const gwHttp = await ok<DeliverabilityTestSendOutcome>("mail.deliverability.test", {
      to: "inbox-check@gmail.example",
      from: "deliverability@acme.example",
      subject: "BP42 HTTP Diagnostic",
    });
    assert.equal(gwHttp.ok, true);
    assert.equal(gwHttp.route, "gateway");
    assert.equal(gwHttp.from, "deliverability@acme.example");
    assert.equal(gwHttp.to, "inbox-check@gmail.example");
    assert.equal(smtp.received.length, 1);
    assert.match(smtp.received[0].data, /BP42 HTTP Diagnostic/);

    const mcpTestInput = {
      to: "inbox-check@outlook.example",
      from: "deliverability@acme.example",
      subject: "BP42 MCP Diagnostic",
    };
    let gwMcp = await tool<DeliverabilityTestSendOutcome>("mail.deliverability.test", mcpTestInput);
    if (gwMcp.refused && await server.confirm(gwMcp.body, ada)) {
      gwMcp = await tool<DeliverabilityTestSendOutcome>("mail.deliverability.test", mcpTestInput);
    }
    assert.equal(gwMcp.refused, false, JSON.stringify(gwMcp.body));
    assert.equal(gwMcp.body.ok, true);
    assert.equal(gwMcp.body.route, "gateway");
    assert.equal(smtp.received.length, 2);
    assert.match(smtp.received[1].data, /BP42 MCP Diagnostic/);
  });
}
