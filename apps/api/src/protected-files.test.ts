import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { browserRoutes, PROOF_HEADER, PROTECTED_REASON, type BrowserView } from "@open-workspace/core/protection";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator, type SoftwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import type { PersonAccessExplanation } from "@open-workspace/core/operations";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Protected files in approved browsers (EN2; ENT-020 to ENT-027, decision 0044), through HTTP and MCP, on SQLite and
 * PostgreSQL. A browser is played here as a browser plays it: a P-256 key the page made, proofs it signs after RFC 9449,
 * an authenticator answering WebAuthn, and, for DBSC, a key the browser registers by itself.
 *
 * EAT-02: the cookies and a proof copied to another profile open nothing; a software key needs WebAuthn again once the
 *         interval passed; a DBSC credential is renewed only by its hardware key.
 * EAT-03: a browser revoked from another, after WebAuthn: its next request is refused, the audit names the revocation.
 *         (Its open collaboration connection is checked against the key's standing every two seconds: protection.test.ts.)
 * EAT-05: MCP, the command line, a document tool and the index's search refuse the content with the reason; lists keep the name.
 * EAT-09: what a protected file's content is answered with is kept by no cache (the browser's storage is the page's: tests/).
 * EAT-12: a Team Drive's manager sees and revokes only her Drive's approvals; the browser keeps the others.
 * ENT-045: Admin's "why can or cannot" names the protection above a file and the person's approved browsers (EN3).
 */

type Engine = "sqlite" | "postgres";

/** A browser profile: its key, made non-extractable on the page, and the proofs it signs. */
function browser() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey;
  const key = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("base64url");
  const signed = (header: object, claims: object, by: KeyObject = privateKey) => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const head = `${encode(header)}.${encode(claims)}`;
    return `${head}.${sign("sha256", Buffer.from(head), { key: by, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  };
  return {
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, key,
    /** A proof of the key for one request (RFC 9449, section 4.2). */
    proof: (method: string, path: string, nonce: string, change: Record<string, unknown> = {}) => signed(
      { typ: "dpop+jwt", alg: "ES256", jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } },
      { jti: randomBytes(12).toString("base64url"), htm: method, htu: `${PAGE}${path}`, iat: Math.floor(Date.now() / 1000), nonce, ...change },
    ),
    /** A DBSC answer, signed by the key the browser keeps in hardware. */
    dbsc: (jti: string) => signed({ typ: "dbsc+jwt", alg: "ES256", jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } }, { jti, iat: Math.floor(Date.now() / 1000) }),
  };
}
type Browser = ReturnType<typeof browser>;

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {});
  const { call, capability, mcp } = server;
  const tool = async (name: string, input: object, who: Headers) => {
    const result = (await mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body?.result;
    if (!result) return { refused: true, text: "" };
    return { refused: Boolean(result.isError), text: String(result.content?.[0]?.text ?? "") };
  };
  const nonce = async (who: Headers) => (await call("GET", browserRoutes.nonce, undefined, who)).body.nonce as string;
  /** A request from a browser profile: the person's cookie and a fresh proof of its key. */
  const proved = async (method: "GET" | "POST", path: string, who: Headers, profile: Browser, body?: object) =>
    call(method, path, body, { ...who, [PROOF_HEADER]: profile.proof(method, path, await nonce(who)) });
  /** Asks for a browser to be approved for places, tying the person to its key with their authenticator. */
  async function ask(who: Headers, profile: Browser, device: SoftwareAuthenticator, places: { type: string; id: string }[]) {
    const options = (await call("POST", browserRoutes.challenge, { jwk: profile.jwk }, who)).body;
    assert.equal(options.key, profile.key, "the challenge names the key");
    const answer = options.create ? { attestation: device.create(options.create, PAGE) } : { assertion: device.get(options.get, PAGE) };
    const asked = await proved("POST", browserRoutes.request, who, profile, { jwk: profile.jwk, name: "Chrome", system: "Windows", places, ...answer });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    return asked.body as BrowserView;
  }
  /** A WebAuthn answer that names a key, for verifying again or revoking. */
  async function assertion(who: Headers, key: string, device: SoftwareAuthenticator) {
    const options = (await call("POST", browserRoutes.challenge, { key }, who)).body;
    return device.get(options.get, PAGE);
  }
  const content = (id: string, who: Headers, profile?: Browser) => profile ? proved("GET", routes.fileContent(id), who, profile) : call("GET", routes.fileContent(id), undefined, who);
  return { ...server, tool, nonce, proved, ask, assertion, content };
}

/** Finance, a Team Drive Mia manages, with Ada's budget sheet in it; Legal, Lee's, with a contract; both protected. */
async function finance(world: Awaited<ReturnType<typeof on>>) {
  const { call, capability, person } = world;
  const hedy = await person("hedy", "admin", "default", 600_000);
  const mia = await person("mia", "member", "default", 600_000);
  const lee = await person("lee", "member", "default", 600_000);
  const ada = await person("ada", "member", "default", 600_000);
  const drive = async (name: string, by: Headers) => {
    const made = (await capability(teamDriveOperations.create.id, { name }, by)).body as TeamDrive;
    assert.equal((await capability(teamDriveOperations.addMember.id, { id: made.id, userId: "ada", role: "contentManager" }, by)).status, 200);
    return made;
  };
  const financeDrive = await drive("Finance", mia);
  const legalDrive = await drive("Legal", lee);
  const sheet = async (name: string, parentId: string) => {
    const made = (await call("POST", routes.files, { kind: "sheet", name, parentId }, ada)).body as FileView;
    const saved = await call("PUT", routes.fileContent(made.id), { content: { id: made.id, sheets: { s1: { cellData: { 0: { 0: { v: 42 } } } } } }, preview: `${name}: 42` }, ada);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    return made;
  };
  const budget = await sheet("Budget 2027", financeDrive.id);
  const contract = await sheet("Contract", legalDrive.id);
  // Finance: its manager protects it and approves. Legal: an administrator protects it, and only administrators approve.
  for (const [place, by, approvers] of [[financeDrive.id, mia, "managers"], [legalDrive.id, hedy, "administrators"]] as const) {
    const set = await capability("authorization.protection.set", { resource: { type: "drive.file", id: place }, reverifyHours: 1, approvers }, by);
    assert.equal(set.status, 200, JSON.stringify(set.body));
  }
  return { hedy, mia, lee, ada, financeDrive, legalDrive, budget, contract };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`ENT-020 to ENT-022 and EAT-02 on ${where}: only an approved browser's fresh proof opens a protected sheet`, async (context) => {
    const world = await on(context, engine);
    const { call, capability, ask, content, proved, nonce, database } = world;
    const { ada, mia, hedy, financeDrive, budget } = await finance(world);
    const grace = await world.person("grace", "member", "default", 600_000);
    const place = { type: "drive.file", id: financeDrive.id };

    // Protection only adds where from: the name still shows, its content and preview do not.
    const listed = ((await call("GET", routes.files, undefined, ada)).body as FileView[]).find((file) => file.id === budget.id)!;
    assert.equal(listed.name, "Budget 2027");
    assert.equal(listed.protected, true);
    assert.equal(listed.preview, undefined, "a list holds back a protected file's first lines");
    const refused = await content(budget.id, ada);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.message, PROTECTED_REASON);
    assert.deepEqual(refused.body.detail, { protected: true, places: [place], need: "browser" });
    assert.equal(refused.headers["cache-control"], "private, no-store");
    // Someone the sharing does not let read gets nothing, protected or not: protection adds no reader.
    assert.equal((await content(budget.id, grace)).status, 404);
    // Protection is people's to set: not offered to programs, and not to a member who does not manage the Drive.
    assert.equal((await capability("authorization.protection.set", { resource: { type: "drive.file", id: budget.id } }, ada)).status, 403);
    assert.deepEqual(((await capability("authorization.protection.list", {}, mia)).body.places as { id: string }[]).map((place) => place.id), [financeDrive.id]);
    assert.equal(((await capability("authorization.protection.list", {}, hedy)).body.places as unknown[]).length, 2);

    // Ada's laptop asks, with her security key; it waits for Mia.
    const laptop = browser();
    const key = softwareAuthenticator();
    const waiting = await ask(ada, laptop, key, [place]);
    assert.deepEqual(waiting.approvals.map((approval) => [approval.place.id, approval.state]), [[financeDrive.id, "pending"]]);
    assert.equal((await content(budget.id, ada, laptop)).body.detail.need, "approval");
    const pending = (await capability("authorization.approval.list", { state: "pending" }, mia)).body.browsers as BrowserView[];
    assert.deepEqual(pending.map((entry) => [entry.user, entry.key, entry.name, entry.hardware]), [["ada", laptop.key, "Chrome", false]]);
    const approved = await capability("authorization.approval.approve", { key: laptop.key, user: "ada" }, mia);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const expiresAt = (approved.body as BrowserView).approvals[0].expiresAt!;
    assert.ok(Math.abs(expiresAt - (Date.now() + 90 * 24 * 3600_000)) < 60_000, "an approval lasts 90 days by default");

    // Now the laptop opens it, and the opening is in the audit with the key and the address.
    const opened = await content(budget.id, ada, laptop);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.headers["cache-control"], "private, no-store");
    assert.match(String(opened.body.sheets ? JSON.stringify(opened.body) : opened.body), /42/);
    const audit = (await capability("admin.audit.list", { kind: "authorization.protected", resource: budget.id }, hedy)).body as { capability: string; outcome: string; operation: { browser?: { key?: string } } }[];
    assert.ok(audit.some((record) => record.capability === "authorization.protected.open" && record.operation.browser?.key === laptop.key));
    assert.ok(audit.some((record) => record.capability === "authorization.protected.refuse"));

    // EAT-02. The cookie alone, copied to another profile, opens nothing.
    assert.equal((await content(budget.id, ada)).status, 403);
    // A proof copied with it is used up: once-only.
    const copied = laptop.proof("GET", routes.fileContent(budget.id), await nonce(ada));
    assert.equal((await call("GET", routes.fileContent(budget.id), undefined, { ...ada, [PROOF_HEADER]: copied })).status, 200);
    assert.equal((await call("GET", routes.fileContent(budget.id), undefined, { ...ada, [PROOF_HEADER]: copied })).status, 403, "a proof seen before");
    // A proof for another address, too old, or with a nonce the server never gave, proves nothing.
    const other = laptop.proof("GET", routes.fileContent(financeDrive.id), await nonce(ada));
    assert.equal((await call("GET", routes.fileContent(budget.id), undefined, { ...ada, [PROOF_HEADER]: other })).status, 403);
    const old = laptop.proof("GET", routes.fileContent(budget.id), await nonce(ada), { iat: Math.floor(Date.now() / 1000) - 600 });
    assert.equal((await call("GET", routes.fileContent(budget.id), undefined, { ...ada, [PROOF_HEADER]: old })).status, 403);
    const invented = laptop.proof("GET", routes.fileContent(budget.id), "a-nonce-nobody-gave");
    assert.equal((await call("GET", routes.fileContent(budget.id), undefined, { ...ada, [PROOF_HEADER]: invented })).status, 403);
    // Another profile makes its own key, which nobody approved.
    assert.equal((await content(budget.id, ada, browser())).body.detail.need, "approval");
    // Another person's session with Ada's key proves nothing for them.
    const mias = await content(budget.id, mia, laptop);
    assert.equal(mias.status, 403);

    // A software key copied with the whole profile works only until the interval: then WebAuthn again (ENT-023).
    await database.accounts.browsers!.verified(laptop.key, Date.now() - 2 * 3600_000);
    const stale = await content(budget.id, ada, laptop);
    assert.equal(stale.status, 403);
    assert.equal(stale.body.detail.need, "verification");
    const again = await proved("POST", browserRoutes.verify, ada, laptop, { assertion: await world.assertion(ada, laptop.key, key) });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal((await content(budget.id, ada, laptop)).status, 200);
  });

  test(`EAT-02 with DBSC on ${where}: the browser's hardware key renews a five-minute credential, and nothing else does`, async (context) => {
    const world = await on(context, engine);
    const { call, capability, assertion, content } = world;
    const { ada, mia, financeDrive, budget } = await finance(world);
    const hardware = browser();
    const device = softwareAuthenticator();
    // The page offers DBSC; the browser registers a session with the key it keeps in its TPM.
    const offered = await call("GET", `${browserRoutes.current}?dbsc=1`, undefined, ada);
    const registration = String(offered.headers["secure-session-registration"] ?? "");
    const challenge = /challenge="([^"]+)"/.exec(registration)?.[1];
    assert.ok(challenge, registration);
    const registered = await call("POST", browserRoutes.dbscRegistration, undefined, { ...ada, "secure-session-response": hardware.dbsc(challenge!) });
    assert.equal(registered.status, 200, JSON.stringify(registered.body));
    assert.equal(registered.body.session_identifier, hardware.key);
    const credential = String(registered.headers["set-cookie"]).split(";")[0];
    assert.match(String(registered.headers["set-cookie"]), /Max-Age=300/, "a credential lives five minutes");
    const bound = { ...ada, cookie: `${ada.cookie}; ${credential}` };
    // A registration answers a challenge given here only once.
    assert.equal((await call("POST", browserRoutes.dbscRegistration, undefined, { ...ada, "secure-session-response": hardware.dbsc(challenge!) })).status, 400);

    // Ada ties herself to that key with WebAuthn and asks; Mia approves.
    const options = (await call("POST", browserRoutes.challenge, { key: hardware.key }, bound)).body;
    const asked = await call("POST", browserRoutes.request, { name: "Edge", system: "Windows", places: [{ type: "drive.file", id: financeDrive.id }], attestation: device.create(options.create, PAGE) }, bound);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.equal((asked.body as BrowserView).hardware, true);
    assert.equal((await capability("authorization.approval.approve", { key: hardware.key, user: "ada" }, mia)).status, 200);
    assert.equal((await content(budget.id, bound)).status, 200, "the credential cookie is the proof");
    // Hardware keys are not asked again after the interval.
    await world.database.accounts.browsers!.verified(hardware.key, Date.now() - 48 * 3600_000);
    assert.equal((await content(budget.id, bound)).status, 200);

    // Refreshing asks for a signature by the hardware key: a copy of the profile without the TPM gets no credential.
    const asking = await call("POST", browserRoutes.dbscRefresh, undefined, { ...bound, "secure-session-id": hardware.key });
    assert.equal(asking.status, 403);
    const renewal = /^"([^"]+)"/.exec(String(asking.headers["secure-session-challenge"]))?.[1];
    assert.ok(renewal);
    const copy = browser();
    assert.equal((await call("POST", browserRoutes.dbscRefresh, undefined, { ...bound, "secure-session-id": hardware.key, "secure-session-response": copy.dbsc(renewal!) })).status, 400);
    const renewed = await call("POST", browserRoutes.dbscRefresh, undefined, { ...bound, "secure-session-id": hardware.key, "secure-session-response": hardware.dbsc(renewal!) });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.match(String(renewed.headers["set-cookie"]), /Max-Age=300/);
    const replayed = await call("POST", browserRoutes.dbscRefresh, undefined, { ...bound, "secure-session-id": hardware.key, "secure-session-response": hardware.dbsc(renewal!) });
    assert.equal(replayed.status, 400, "a challenge is answered once");
    // A credential the server never issued is nobody's.
    assert.equal((await content(budget.id, { ...ada, cookie: `${ada.cookie}; ow_bound=${randomBytes(32).toString("base64url")}` })).status, 403);
    void assertion;
  });

  test(`EAT-03 and ENT-026 on ${where}: a lost browser revoked from another ends at once, and the audit names it`, async (context) => {
    const world = await on(context, engine);
    const { call, capability, ask, content, assertion, proved } = world;
    const { ada, mia, hedy, financeDrive, budget } = await finance(world);
    const laptop = browser();
    const key = softwareAuthenticator();
    await ask(ada, laptop, key, [{ type: "drive.file", id: financeDrive.id }]);
    await capability("authorization.approval.approve", { key: laptop.key, user: "ada" }, mia);
    assert.equal((await content(budget.id, ada, laptop)).status, 200);
    // The laptop has a sheet of the Drive open in its editor: the collaboration service answers what it may do there.
    const plan = (await call("POST", routes.files, { kind: "sheet", name: "Plan", parentId: financeDrive.id }, ada)).body as FileView;
    const opened = await proved("POST", routes.fileUnit(plan.id), ada, laptop, {});
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.headers["cache-control"], "private, no-store");
    const may = async () => ((await proved("POST", "/universer-api/authz/-/object/-/batch_allowed", ada, laptop, { requests: [{ unitID: plan.id, objectID: plan.id, actions: [0] }] }))
      .body.objectActions as { actions: { allowed: boolean }[] }[])[0].actions[0].allowed;
    assert.equal(await may(), true);

    // Her phone's browser needs no approval to revoke the laptop, only a recent sign-in and WebAuthn.
    const phone = await world.person("ada", "member", "default", 600_000);
    const mine = (await capability("identity.browser.list", {}, phone)).body.browsers as BrowserView[];
    assert.deepEqual(mine.map((entry) => [entry.key, entry.approvals.map((approval) => approval.state)]), [[laptop.key, ["approved"]]]);
    const withoutCheck = await call("POST", browserRoutes.revoke, { key: laptop.key }, phone);
    assert.equal(withoutCheck.status, 400, "WebAuthn is asked");
    const revoked = await call("POST", browserRoutes.revoke, { key: laptop.key, assertion: await assertion(phone, laptop.key, key) }, phone);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.ok((revoked.body as BrowserView).revokedAt);

    // Nothing the laptop sends afterwards is accepted: content, verifying again, asking again with the same key.
    const after = await content(budget.id, ada, laptop);
    assert.equal(after.status, 403);
    assert.equal(after.body.detail.need, "approval");
    assert.equal((await proved("POST", browserRoutes.verify, ada, laptop, { assertion: await assertion(ada, laptop.key, key) })).status, 403);
    const options = (await call("POST", browserRoutes.challenge, { jwk: laptop.jwk }, ada)).body;
    const reasked = await proved("POST", browserRoutes.request, ada, laptop, { jwk: laptop.jwk, name: "Chrome", system: "Windows", places: [{ type: "drive.file", id: financeDrive.id }], assertion: key.get(options.get, PAGE) });
    assert.equal(reasked.status, 403);
    // The collaboration check asks the same standing, as it does every two seconds for an open editor: nothing is left.
    assert.equal(await may(), false);

    const audit = (await capability("admin.audit.list", { kind: "identity.browser", resource: laptop.key }, hedy)).body as { capability: string; actor: { id: string }; operation: { browser?: { key?: string; reason?: string } } }[];
    assert.ok(audit.some((record) => record.capability === "identity.browser.revoke" && record.actor.id === "ada" && record.operation.browser?.key === laptop.key));
    assert.ok(audit.some((record) => record.capability === "identity.browser.request"));
    void mia;
  });

  test(`EAT-05 on ${where}: every way in that is not an approved browser is refused with the reason, and lists keep the name`, async (context) => {
    const world = await on(context, engine);
    const { tool, call, capability, app } = world;
    const { ada, budget, financeDrive } = await finance(world);
    const assistant = await app("Ada's assistant", ada, "read write");

    const read = await tool("drive.file.read", { id: budget.id }, assistant.headers);
    assert.equal(read.refused, true);
    assert.match(read.text, /protected: open it in an approved browser/);
    // The editors' collaboration answers nothing for it to a request without an approved browser's proof.
    assert.equal((await call("POST", routes.fileUnit(budget.id), {}, ada)).body.message, PROTECTED_REASON);
    // The command line is HTTP with its own mark; a browser's proof means nothing there.
    const cli = await call("POST", "/workspace-api/capabilities/drive.file.read", { id: budget.id }, { ...assistant.headers, "x-workspace-client": "cli" });
    assert.equal(cli.status, 403);
    assert.equal(cli.body.message, PROTECTED_REASON);
    // Ada's own capability call from the page is not the page's route: no proof is taken there either.
    const page = await call("POST", "/workspace-api/capabilities/drive.file.read", { id: budget.id }, ada);
    assert.equal(page.status, 403);

    // Lists and search name it.
    const list = await tool("drive.file.list", {}, assistant.headers);
    assert.equal(list.refused, false);
    assert.ok(list.text.includes("Budget 2027"));
    const found = await capability("drive.file.search", { query: "Budget" }, ada);
    assert.ok((found.body.files as { id: string; preview?: string }[]).some((file) => file.id === budget.id && file.preview === undefined));
    const explained = await capability("drive.access.explain", { id: budget.id }, ada);
    assert.deepEqual(explained.body.protection, { places: [{ type: "drive.file", id: financeDrive.id }], allowed: false, reason: PROTECTED_REASON });
    // Protection is not changed over MCP.
    const set = await tool("authorization.protection.remove", { resource: { type: "drive.file", id: financeDrive.id } }, assistant.headers);
    assert.equal(set.refused, true);
  });

  test(`EAT-12 on ${where}: a Team Drive's manager approves and revokes for her Drive only`, async (context) => {
    const world = await on(context, engine);
    const { capability, ask, content } = world;
    const { ada, mia, lee, financeDrive, legalDrive, budget, contract } = await finance(world);
    const laptop = browser();
    const key = softwareAuthenticator();
    const places = [{ type: "drive.file", id: financeDrive.id }, { type: "drive.file", id: legalDrive.id }];
    await ask(ada, laptop, key, places);

    // Mia sees the request for her Drive only; Lee for his.
    const forMia = (await capability("authorization.approval.list", {}, mia)).body.browsers as BrowserView[];
    assert.deepEqual(forMia.flatMap((entry) => entry.approvals.map((approval) => approval.place.id)), [financeDrive.id]);
    const notHers = await capability("authorization.approval.approve", { key: laptop.key, user: "ada", places: [places[1]] }, mia);
    assert.equal(notHers.status, 403);
    assert.equal((await capability("authorization.approval.approve", { key: laptop.key, user: "ada" }, mia)).status, 200);
    // Legal lets administrators alone approve: Lee manages the Drive and still is offered nothing.
    assert.deepEqual((await capability("authorization.approval.list", {}, lee)).body.browsers, []);
    const hedy = await world.person("hedy", "admin", "default", 600_000);
    assert.equal((await capability("authorization.approval.approve", { key: laptop.key, user: "ada" }, hedy)).status, 200);
    assert.equal((await content(budget.id, ada, laptop)).status, 200);
    assert.equal((await content(contract.id, ada, laptop)).status, 200);

    // Mia revokes: her Drive's approval ends, the browser keeps Legal's.
    const revoked = await capability("authorization.approval.revoke", { key: laptop.key, user: "ada" }, mia);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.deepEqual((revoked.body as BrowserView).approvals.map((approval) => [approval.place.id, approval.state]), [[financeDrive.id, "revoked"]]);
    assert.equal((await content(budget.id, ada, laptop)).status, 403);
    assert.equal((await content(contract.id, ada, laptop)).status, 200, "the browser keeps its approvals for other places");
  });

  test(`ENT-045 on ${where}: why someone can or cannot names the protection and the person's approved browsers`, async (context) => {
    const world = await on(context, engine);
    const { capability, ask } = world;
    const { ada, mia, hedy, financeDrive, budget } = await finance(world);
    const explain = async () => {
      const answer = await capability("admin.access.explain", { user: "ada", file: budget.id }, hedy);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body as PersonAccessExplanation;
    };
    const browserReasons = (answer: PersonAccessExplanation) => answer.more.filter((reason) => reason.kind === "browser");

    // Protected, and no browser of hers approved: the content opens for her nowhere; sharing is not protection's.
    const before = await explain();
    assert.deepEqual(before.more.filter((reason) => reason.kind === "protection").map((reason) => [reason.where, reason.by]), [[`drive.file:${financeDrive.id}`, "mia"]]);
    assert.match(before.more.find((reason) => reason.kind === "protection")!.message, /verifies again every 1 hours/);
    assert.deepEqual(browserReasons(before).map((reason) => reason.allows), [false]);
    assert.deepEqual([before.actions.open.allowed, before.actions.change.allowed, before.actions.download.allowed], [false, false, false]);
    assert.ok(before.actions.open.reasons.some((reason) => reason.kind === "role" && reason.allows === true), "her role allows it; protection holds the content back");

    // Her laptop asks: it waits for an approver, and still opens nothing.
    const laptop = browser();
    await ask(ada, laptop, softwareAuthenticator(), [{ type: "drive.file", id: financeDrive.id }]);
    const waiting = await explain();
    assert.ok(browserReasons(waiting).some((reason) => reason.message === "Chrome on Windows waits for an approver to approve it."));
    assert.equal(waiting.actions.open.allowed, false);

    // Mia approves it: the browser is named with its approval, and she may open the file from there.
    assert.equal((await capability("authorization.approval.approve", { key: laptop.key, user: "ada" }, mia)).status, 200);
    const approved = await explain();
    assert.deepEqual(browserReasons(approved).map((reason) => [reason.allows, /^Chrome on Windows, approved until .+, its key kept in the browser\.$/.test(reason.message)]), [[true, true]]);
    assert.deepEqual([approved.actions.open.allowed, approved.actions.download.allowed], [true, true]);
    assert.equal(before.actions.share.allowed, approved.actions.share.allowed, "who may share is the sharing's, approved browser or not");

    // An administrator revokes it: closed again, and said so.
    assert.equal((await capability("authorization.approval.revoke", { key: laptop.key, user: "ada" }, hedy)).status, 200);
    const revoked = await explain();
    assert.equal(revoked.actions.open.allowed, false);
    assert.deepEqual(browserReasons(revoked).map((reason) => reason.allows), [false]);
  });
}
