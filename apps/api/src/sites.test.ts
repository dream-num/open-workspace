import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { embedHtmlAiDisclosure } from "@open-workspace/core/ai-disclosure";
import { installed } from "./server.ts";
import { SITES_REPOSITORY, type SitesRepository } from "@open-workspace/sites-server/repository";
import type { Token } from "@open-workspace/server-core/module";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { defaultAgentPolicy, type AgentPolicy } from "@open-workspace/server-core/agents";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Sites without binding (S1; docs/design/sites.md): a Site is made, its draft changes from a version over HTTP and MCP,
 * its previews are for those who edit or publish, its releases are published and restored, programs publish only where
 * the organization allows it, and its pages are served from an origin of their own to whoever may see them, checked
 * again at every request (SAT-06, SAT-12, SAT-14, SAT-18).
 */

const ORIGIN = "http://sites.localhost:4998";
const onOrigin = { host: "sites.localhost:4998" };

async function server(context: Parameters<typeof accountsServer>[0], database: "sqlite" | "postgres", beforeSiteWrite?: () => Promise<void>, policy?: AgentPolicy,
  withRepository?: (repository: SitesRepository) => SitesRepository) {
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  let made: Awaited<ReturnType<typeof accountsServer>>;
  try {
    const available = (beforeSiteWrite || policy || withRepository) && installed.map((module) => module.manifest.id !== "sites" ? module : {
      ...module, manifest: { ...module.manifest, requires: [...module.manifest.requires ?? [], ...(policy ? [CAPABILITIES] : [])] },
      start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
        if (policy) services.get(CAPABILITIES).registerAgentPolicy(policy);
        if (!beforeSiteWrite && !withRepository) return module.start(host, services);
        const repository = services.get(SITES_REPOSITORY);
        const gated: SitesRepository = beforeSiteWrite
          ? { ...repository, async atomically(work) { await beforeSiteWrite(); return repository.atomically(work); } }
          : repository;
        const provided = withRepository?.(gated) ?? gated;
        return module.start(host, { ...services, get<T>(token: Token<T>): T {
          return token.key === SITES_REPOSITORY.key ? provided as T : services.get(token);
        } });
      },
    });
    made = await accountsServer(context, {
      WORKSPACE_MODULES: "files,drive,authorization,organization,admin,sites", WORKSPACE_SITES_ORIGIN: ORIGIN,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, available);
  } catch (error) {
    await pg?.stop();
    throw error;
  }
  if (pg) context.after(() => pg.stop());
  const toolOf = async (name: string, input: object, headers: Headers) => {
    const answer = await made.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] };
    return { error: Boolean(result.isError), body: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
  };
  /** The page's frame for a Site, as the workspace's page asks for it. */
  const frame = (input: object, who: Headers) => made.call("POST", "/workspace-api/sites/frame", input, { ...who, origin: "http://127.0.0.1:4999" });
  /** A file of a Site, fetched on the Site's origin with the ticket a frame carries. */
  const fetchOnOrigin = async (url: string, headers: Headers = {}) => {
    const { pathname } = new URL(url);
    const response = await made.server.app.inject({ method: "GET", url: pathname, headers: { ...onOrigin, ...headers } });
    return { status: response.statusCode, body: response.body, headers: response.headers };
  };
  return { ...made, tool: toolOf, frame, fetchOnOrigin };
}

for (const database of ["sqlite", "postgres"] as const) {
test(`${database}: publishing imported disclosure without Models keeps the notice outside the page`, async (context) => {
  const { capability, person, frame, fetchOnOrigin } = await server(context, database);
  const owner = await person("ada", "member");
  const source = "<main><p>Guide</p><div role='note'>Written by the editor</div></main>";
  const imported = embedHtmlAiDisclosure(source, { modelUse: "import", contentKind: "published", generatedAt: "2026-12-07T06:00:00Z",
    humanEdited: false, explicitBanner: true, implicitMetadata: false });
  const created = await capability("sites.project.create", { name: "Guide", files: [
    { path: "index.html", content: source }, { path: "details.html", content: imported },
  ] }, owner);
  assert.equal(created.status, 200);
  const site = created.body.id;
  const draft = await frame({ site, version: 1, page: "details.html" }, owner);
  assert.equal(draft.status, 200);
  assert.equal(draft.body.aiNotice, undefined);
  assert.doesNotMatch((await fetchOnOrigin(draft.body.url)).body, /data-open-workspace-ai-banner/);
  assert.equal((await capability("sites.release.publish", { site }, owner)).status, 200);
  const released = await frame({ site, page: "details.html" }, owner);
  assert.equal(released.status, 200);
  assert.equal(released.body.aiNotice, "Contains AI-generated content");
  const html = (await fetchOnOrigin(released.body.url)).body;
  assert.doesNotMatch(html, /data-open-workspace-ai-banner/);
  assert.match(html, /Written by the editor/);
});

test(`${database}: editors read and replace one authored Site element at a fixed revision over HTTP and MCP`, async (context) => {
  const { capability, tool, person } = await server(context, database);
  const owner = await person("ada", "admin"), other = await person("grace", "member");
  const html = '<main><!-- 🪴 --><p>Same</p><p>Same</p><div data-workspace-list="stock"><p>Placeholder</p></div></main>';
  const { body: site } = await capability("sites.project.create", { name: "Test site", files: [{ path: "index.html", content: html }] }, owner);
  const page = { site: site.id, path: "index.html", version: site.version };
  const parts = (await tool("sites_part_read", page, owner)).body.parts as { tag: string; start: number; binding?: string }[];
  assert.deepEqual(parts.map(part => part.tag), ["main", "p", "p", "div"]);
  assert.equal(parts[3].binding, "stock");
  const start = parts[2].start;
  const { body } = await capability("sites.part.read", { ...page, start }, owner);
  assert.equal(body.parts[0].html, "<p>Same</p>");
  const change = { site: site.id, path: page.path, baseVersion: page.version, start, html: "<p>Changed</p>" };
  assert.equal((await tool("sites_part_replace", change, other)).error, true);
  assert.equal((await capability("sites.part.read", page, other)).status >= 400, true);
  assert.equal((await tool("sites_part_replace", change, owner)).error, false);
  assert.equal((await capability("sites.part.replace", change, owner)).status, 409);
  assert.equal((await capability("sites.file.read", { site: site.id, path: page.path }, owner)).body.content,
    html.slice(0, start) + change.html + html.slice(start + "<p>Same</p>".length));
});

test(`${database}: a Site publisher confirms the exact draft, audience and address through Requests`, async (context) => {
  let beforeWrite: (() => Promise<void>) | undefined;
  const { capability, call, app, person } = await server(context, database, async () => { await beforeWrite?.(); }, { decide: async (context, op) => op.id === "sites.release.publish"
    ? { decision: "ask", rule: { key: "publish", level: "organization" }, because: "Review the Site before release." }
    : defaultAgentPolicy.decide(context, op) });
  const admin = await person("admin", "admin"), publisher = await person("ada", "member");
  await person("grace", "member");
  const program = await app("Site editor", publisher);
  const headers = { ...program.headers, "idempotency-key": "release-after-review" };
  assert.equal((await capability("admin.setting.change", { key: "sites.programsPublish", value: true, expectedVersion: 0 }, admin)).status, 200);
  const site = (await capability("sites.project.create", { name: "Weekly Report" }, publisher)).body.id;
  const publish = () => capability("sites.release.publish", { site }, headers);
  async function request() {
    const refusal = await publish();
    const id = refusal.body.detail?.request?.id;
    assert.ok(id, JSON.stringify(refusal.body));
    const detail = await capability("workspace.request.get", { id }, publisher);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal((await capability("workspace.request.get", { id }, admin)).status, 404);
    return detail.body;
  }
  const approve = async (id: string) => assert.equal((await capability("workspace.request.decide", { id, decision: "approve" }, publisher)).status, 200);
  const first = await request();
  assert.deepEqual(first.shown.site, { address: "/s/weekly-report", audience: [{ kind: "user", id: "ada" }], inherited: false });
  assert.equal(first.shown.targetVersion, "1");
  await approve(first.id);
  const asset = (await call("POST", "/workspace-api/files", { kind: "upload", name: "logo.svg", mediaType: "image/svg+xml", parentId: null }, publisher)).body.id;
  const put = (text: string) => call("PUT", `/workspace-api/files/${asset}/bytes`, Buffer.from(text), { ...publisher, "content-type": "application/octet-stream" });
  assert.equal((await put("<svg>first</svg>")).status, 200);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [
    { path: "index.html", content: "<img src='logo.svg'>" }, { path: "logo.svg", driveFile: asset },
  ] }, publisher)).status, 200);
  const revised = await request();
  assert.notEqual(revised.id, first.id);
  assert.equal(revised.shown.targetVersion, "2");
  assert.equal(revised.shown.attachments[0].id, "logo.svg");
  await approve(revised.id);
  assert.equal((await put("<svg>second</svg>")).status, 200);
  const newMedia = await request();
  assert.notEqual(newMedia.id, revised.id);
  assert.notEqual(newMedia.shown.attachments[0].version, revised.shown.attachments[0].version);
  await approve(newMedia.id);
  assert.equal((await capability("sites.access.grant", { site, subject: { kind: "user", id: "grace" }, role: "viewer" }, publisher)).status, 200);
  const wider = await request();
  assert.notEqual(wider.id, newMedia.id);
  assert.deepEqual(wider.shown.site.audience.map((subject: { id: string }) => subject.id), ["ada", "grace"]);
  assert.deepEqual((await capability("sites.release.list", { site }, publisher)).body, []);
  await approve(wider.id);
  // Admission and invocation each read the review. Move the draft after both, just before its release transaction.
  let reached!: () => void, resume!: () => void;
  const beforePublication = new Promise<void>(resolve => { reached = resolve; });
  const continuePublication = new Promise<void>(resolve => { resume = resolve; });
  let transactions = 0;
  beforeWrite = async () => {
    if (++transactions !== 3) return;
    beforeWrite = undefined;
    reached();
    await continuePublication;
  };
  const racing = publish();
  await Promise.race([beforePublication, racing.then(() => assert.fail("Expected to pause before publishing."))]);
  try {
    assert.equal((await capability("sites.draft.update", { site, baseVersion: 2, put: [{ path: "index.html", content: "<h1>Final report</h1>" }] }, publisher)).status, 200);
  } finally { resume(); }
  const withheld = await racing;
  const replacement = withheld.body.detail?.request?.id;
  assert.ok(replacement && replacement !== wider.id, JSON.stringify(withheld.body));
  assert.equal((await request()).id, replacement);
  assert.deepEqual((await capability("sites.release.list", { site }, publisher)).body, []);
  await approve(replacement);
  const release = await publish();
  assert.equal(release.status, 200, JSON.stringify(release.body));
  assert.equal(release.body.release.version, 3);
  assert.equal((await publish()).body.release.id, release.body.release.id);
  assert.equal((await capability("sites.release.list", { site }, publisher)).body.length, 1);
});

test(`${database}: a Site is made, changed from a version over HTTP and MCP, previewed and published, and programs publish only where allowed (SAT-06, SAT-14, SAT-18)`, async (context) => {
  const { capability, person, app, tool, call, frame, fetchOnOrigin, organization } = await server(context, database);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const eve = await person("eve", "member");
  const alan = await person("alan", "member");
  const hedy = await person("hedy", "admin");

  const invalid = await capability("sites.project.create", { name: "Invalid draft", files: [{ path: "../outside", content: "invalid" }] }, ada);
  assert.equal(invalid.status, 400);
  const afterFailure = await capability("drive.file.list", {}, ada);
  assert.ok(afterFailure.body.every((file: { name: string }) => file.name !== "Invalid draft"));
  // A Site without any sheet: Office is not involved (SAT-06).
  const made = await capability("sites.project.create", { name: "Equipment Borrowing", template: "project" }, ada);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const site = made.body.id as string;
  assert.equal(made.body.version, 1);
  assert.deepEqual(made.body.files.map((file: { path: string }) => file.path), ["index.html", "resources.html", "style.css"]);
  assert.deepEqual(made.body.access, { canEdit: true, canPublish: true, canView: true, canShare: true, canManage: true });
  assert.equal(made.body.published, null);
  assert.match(made.body.preview, new RegExp(`/#/sites/preview/${site}/1$`));
  // It is a file of Drive, with Drive's owner and sharing.
  const listed = await capability("drive.file.list", {}, ada);
  assert.equal(listed.body.find((file: { id: string }) => file.id === site)?.kind, "site");

  const changed = await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Borrow equipment</h1>" }] }, ada);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.version, 2);
  assert.match(changed.body.preview, /\/#\/sites\/preview\/.+\/2$/);
  const stale = await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Old</h1>" }] }, ada);
  assert.equal(stale.status, 409);
  assert.match(stale.body.message, /version 2/);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 2, put: [{ path: "../secret", content: "x" }] }, ada)).status, 400);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 2, put: [{ path: "_workspace/bridge.js", content: "x" }] }, ada)).status, 400);

  // An outside agent over MCP, signed in for Ada with the device flow: a new version and its preview (SAT-14 step 2).
  const agent = await app("Claude", ada);
  const viaMcp = await tool("sites_draft_update", { site, baseVersion: 2, put: [{ path: "about.html", content: "<p>About</p>" }] }, agent.headers);
  assert.equal(viaMcp.error, false, String(viaMcp.body));
  assert.equal(viaMcp.body.version, 3);
  const versions = await capability("sites.draft.versions", { site }, ada);
  assert.deepEqual(versions.body.map((entry: { version: number; via?: string }) => [entry.version, entry.via ?? null]), [[3, "Claude"], [2, null], [1, null]]);
  const conflict = await tool("sites_draft_update", { site, baseVersion: 2, put: [{ path: "about.html", content: "<p>Late</p>" }] }, agent.headers);
  assert.equal(conflict.error, true);
  assert.match(String(conflict.body), /version 3/);

  // Another organization's caller does not find the Site at all.
  await organization("other", "Other");
  const outsider = await person("oscar", "owner", "other");
  assert.equal((await capability("sites.project.get", { site }, outsider)).status, 404);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 3, put: [{ path: "x.html", content: "x" }] }, outsider)).status, 404);
  assert.equal((await capability("sites.project.get", { site }, alan)).status, 404);

  // Grace edits the draft; editors do not publish unless the owners let them (SAT-14 step 4).
  assert.equal((await capability("drive.access.grant", { id: site, subject: { kind: "user", id: "grace" }, role: "editor" }, ada)).status, 200);
  const graceSees = await capability("sites.project.get", { site }, grace);
  assert.deepEqual(graceSees.body.access, { canEdit: true, canPublish: false, canView: true, canShare: false, canManage: false });
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 3, put: [{ path: "contact.html", content: "<p>Contact</p>" }] }, grace)).status, 200);
  const graceRefused = await capability("sites.release.publish", { site }, grace);
  assert.equal(graceRefused.status, 403);
  assert.match(graceRefused.body.message, /publish/);

  // Ada publishes from the page; her app is refused until the organization lets programs publish.
  const published = await capability("sites.release.publish", { site, version: 3 }, ada);
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.release.number, 1);
  assert.equal(published.body.address, "equipment-borrowing");
  assert.match(published.body.url, /\/s\/equipment-borrowing$/);
  const programRefused = await tool("sites_release_publish", { site }, agent.headers);
  assert.equal(programRefused.error, true);
  assert.match(String(programRefused.body), /programs/);
  assert.equal((await capability("admin.setting.change", { key: "sites.programsPublish", value: true, expectedVersion: 0 }, hedy)).status, 200);
  const programPublished = await tool("sites_release_publish", { site }, agent.headers);
  assert.equal(programPublished.error, false, String(programPublished.body));
  assert.equal(programPublished.body.release.number, 2);
  assert.equal(programPublished.body.release.version, 4);
  assert.equal(programPublished.body.release.via, "Claude");
  const audit = await capability("admin.audit.list", { capability: "sites.release.publish" }, hedy);
  const byProgram = audit.body.find((record: { outcome: string; delegation?: { name: string } }) => record.outcome === "done" && record.delegation);
  assert.deepEqual([byProgram.actor.id, byProgram.delegation.name], ["ada", "Claude"]);

  // Eve sees the published site and not the draft's previews (SAT-14 step 1); Alan sees nothing.
  assert.equal((await capability("sites.access.grant", { site, subject: { kind: "user", id: "eve" }, role: "viewer" }, ada)).status, 200);
  const eveSees = await capability("sites.project.get", { site }, eve);
  assert.deepEqual(eveSees.body.access, { canEdit: false, canPublish: false, canView: true, canShare: false, canManage: false });
  assert.equal(eveSees.body.preview, undefined);
  const nextDraft = await capability("sites.draft.update", { site, baseVersion: 4, put: [{ path: "next-draft.html", content: "<p>Draft only</p>" }] }, ada);
  assert.equal(nextDraft.status, 200);
  const publicProject = (await capability("sites.project.get", { site }, eve)).body;
  assert.equal(publicProject.version, 4);
  assert.ok(publicProject.files.every((file: { path: string }) => file.path !== "next-draft.html"));
  assert.equal((await capability("sites.preview.create", { site }, eve)).status, 403);
  assert.equal((await frame({ site, version: 4 }, eve)).status, 403);
  assert.equal((await frame({ site }, alan)).status, 404);
  // Agents read who sees it; changing it is for people.
  assert.equal((await tool("sites_access_get", { site }, agent.headers)).error, false);
  assert.equal((await tool("sites_access_grant", { site, subject: { kind: "members" }, role: "viewer" }, agent.headers)).error, true);

  // The published site, by its address, in a frame from the Site's origin (SAT-12).
  const opened = await frame({ site: "equipment-borrowing" }, eve);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(opened.body.origin, ORIGIN);
  assert.equal(opened.body.info.release, 2);
  assert.ok(opened.body.url.startsWith(`${ORIGIN}/t/`));
  const homePage = await fetchOnOrigin(opened.body.url);
  assert.equal(homePage.status, 200, homePage.body);
  assert.match(homePage.body, /<h1>Borrow equipment<\/h1>/);
  assert.match(homePage.body, new RegExp(`<script src="/_workspace/bridge.js" data-site="${site}" data-host="http://127.0.0.1:4999"></script>`));
  const policy = String(homePage.headers["content-security-policy"]).split("; ");
  for (const directive of ["frame-ancestors http://127.0.0.1:4999", "sandbox allow-scripts", "connect-src 'none'", "worker-src 'none'"]) {
    assert.ok(policy.includes(directive), directive);
  }
  assert.equal(homePage.headers["cache-control"], "no-store");
  assert.equal(homePage.headers["set-cookie"], undefined);
  assert.equal((await fetchOnOrigin(`${opened.body.url}contact`)).status, 200);
  assert.equal((await fetchOnOrigin(`${opened.body.url}nowhere.html`)).status, 404);
  // Opened on its own, outside the frame, it goes to the workspace's address for it.
  const alone = await fetchOnOrigin(opened.body.url, { "sec-fetch-dest": "document" });
  assert.equal(alone.status, 303);
  assert.equal(alone.headers.location, `http://127.0.0.1:4999/#/sites/view/${site}`);
  // A forged or altered ticket opens nothing; the workspace's host serves no Site; the Site's origin serves nothing else.
  const ticket = new URL(opened.body.url).pathname.split("/")[2];
  const bridgeInfo = (credentials: Headers) => call("POST", "/workspace-api/sites/frame-info", { site, ticket }, credentials);
  assert.deepEqual((await bridgeInfo(eve)).body, opened.body.info);
  assert.equal((await bridgeInfo(ada)).status, 403);
  const forged = opened.body.url.replace(ticket, `wrong${ticket}`);
  assert.equal((await fetchOnOrigin(forged)).status, 403);
  assert.equal((await call("GET", new URL(opened.body.url).pathname, undefined, eve)).status, 404);
  assert.equal((await fetchOnOrigin(`${ORIGIN}/workspace-api/session`, { cookie: eve.cookie })).status, 404);
  assert.equal((await fetchOnOrigin(`${ORIGIN}/_workspace/bridge.js`)).status, 200);
  // Access taken away ends at the next request (SAT-17).
  assert.equal((await capability("sites.access.revoke", { site, subject: { kind: "user", id: "eve" } }, ada)).status, 200);
  assert.equal((await fetchOnOrigin(opened.body.url)).status, 404);
  assert.equal((await bridgeInfo(eve)).status, 404);

  // Restoring publishes the first release again at the same address.
  const releases = await capability("sites.release.list", { site }, ada);
  assert.deepEqual(releases.body.map((release: { number: number }) => release.number), [2, 1]);
  const first = releases.body[1].id as string;
  const restored = await capability("sites.release.restore", { site, release: first }, ada);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual([restored.body.release.number, restored.body.release.version, restored.body.release.restoredFrom], [3, 3, first]);
  const graceFrame = await frame({ site }, grace);
  assert.equal(graceFrame.body.info.version, 3);
  assert.equal((await fetchOnOrigin(`${graceFrame.body.url}contact.html`)).status, 404, "the restored release is version 3, before contact.html");
  // Grace previews the draft as its editor.
  const preview = await frame({ site, version: 4 }, grace);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal((await fetchOnOrigin(`${preview.body.url}contact.html`)).status, 200);
  // The published address leads to the page.
  const link = await call("GET", "/s/equipment-borrowing", undefined, {});
  assert.equal(link.status, 302);
  assert.equal(link.headers.location, "/#/sites/view/equipment-borrowing");
});

test(`${database}: larger uploads and Drive media retain the released revision under the Site's sharing`, async (context) => {
  const { person, capability, call, frame, fetchOnOrigin, database: storage } = await server(context, database);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const eve = await person("eve", "member");
  const admin = await person("hedy", "admin");
  const put = async (id: string, bytes: string) => {
    const saved = await call("PUT", `/workspace-api/files/${id}/bytes`, Buffer.from(bytes), { ...ada, "content-type": "application/octet-stream" });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  };
  const upload = async (name: string, mediaType: string, bytes: string) => {
    const made = await call("POST", "/workspace-api/files", { kind: "upload", name, parentId: null, mediaType, size: Buffer.byteLength(bytes) }, ada);
    assert.ok(made.status < 300, JSON.stringify(made.body));
    await put(made.body.id, bytes);
    return made.body.id as string;
  };
  const site = (await capability("sites.project.create", { name: "Media" }, ada)).body.id;
  const image = await upload("logo.svg", "image/svg+xml", "<svg>first revision</svg>");
  const original = (await storage.files.content("default", image))!.blob!;
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "logo.svg", driveFile: image, sha256: "0".repeat(64) }] }, ada)).status, 412);
  const files = [{ path: "index.html", content: "<img src='logo.svg'>" }, { path: "logo.svg", driveFile: image }];
  const manifest = await upload("draft.ndjson", "application/x-ndjson", files.map((file) => JSON.stringify(file)).join("\n"));
  assert.equal((await capability("admin.setting.change", { key: "sites.draftFiles", value: 1, expectedVersion: 0 }, admin)).status, 200);
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, files }, ada)).status, 400);
  const committed = await capability("sites.draft.update", { site, baseVersion: 1, upload: manifest }, ada);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const review = () => capability("sites.preview.create", { site, version: 2, publication: true }, ada);
  const first = await review();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.publication.media, [{ path: "logo.svg", hash: createHash("sha256").update("<svg>first revision</svg>").digest("hex") }]);
  assert.deepEqual(first.body.publication.audience, [{ kind: "user", id: "ada" }]);
  assert.ok(!JSON.stringify(first.body.publication).includes(image));
  const released = await capability("sites.release.publish", { site, version: 2, review: first.body.publication.token }, ada);
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal((await capability("sites.access.grant", { site, subject: { kind: "user", id: "eve" }, role: "viewer" }, ada)).status, 200);
  assert.equal((await capability("sites.access.grant", { site, subject: { kind: "user", id: "grace" }, role: "editor" }, ada)).status, 200);
  assert.equal((await capability("drive.access.grant", { id: image, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
  assert.equal((await capability("sites.release.publish", { site }, grace)).status, 403);
  assert.equal((await capability("sites.preview.create", { site, publication: true }, eve)).status, 403);
  assert.equal((await capability("sites.release.publish", { site, version: 2, review: first.body.publication.token }, ada)).status, 409);
  const widened = await review();
  assert.equal(widened.status, 200, JSON.stringify(widened.body));
  assert.deepEqual(widened.body.publication.audience, ["ada", "eve", "grace"].map(id => ({ kind: "user", id })));
  const details = await capability("sites.project.get", { site }, eve);
  assert.ok(!JSON.stringify(details.body).includes(image), "the release never exposes an underlying Drive ID");
  const opened = await frame({ site }, eve);
  assert.equal(opened.status, 200);
  const url = new URL("logo.svg", opened.body.url).href;
  assert.equal((await fetchOnOrigin(url)).body, "<svg>first revision</svg>");
  await put(image, "<svg>second revision</svg>");
  assert.equal((await fetchOnOrigin(url)).body, "<svg>first revision</svg>");
  assert.equal((await capability("sites.release.publish", { site, version: 2, review: widened.body.publication.token }, ada)).status, 409);
  const updated = await review();
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.notEqual(updated.body.publication.media[0].hash, widened.body.publication.media[0].hash);
  const second = await capability("sites.release.publish", { site, version: 2, review: updated.body.publication.token }, ada);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(await storage.files.referencedBlobs([original]), [original], "Drive retains the previous release after the source changed");
  const nextFrame = await frame({ site }, eve);
  assert.equal((await fetchOnOrigin(new URL("logo.svg", nextFrame.body.url).href)).body, "<svg>second revision</svg>");
  const restored = await capability("sites.release.restore", { site, release: released.body.release.id }, ada);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  // A previously granted organization audience is subject to today's sharing policy when republishing media.
  assert.equal((await capability("sites.access.grant", { site, subject: { kind: "members" }, role: "viewer" }, ada)).status, 200);
  assert.equal((await capability("admin.setting.change", { key: "authorization.shareWithMembers", value: false, expectedVersion: 0 }, admin)).status, 200);
  assert.equal((await capability("sites.release.publish", { site }, ada)).status, 403);
  assert.equal((await capability("sites.access.revoke", { site, subject: { kind: "members" } }, ada)).status, 200);
  const restoredFrame = await frame({ site }, eve);
  assert.equal((await fetchOnOrigin(new URL("logo.svg", restoredFrame.body.url).href)).body, "<svg>first revision</svg>");
  assert.equal((await capability("drive.file.trash", { id: image }, ada)).status, 200);
  assert.equal((await fetchOnOrigin(url)).body, "<svg>first revision</svg>");
  assert.equal((await capability("sites.access.revoke", { site, subject: { kind: "user", id: "eve" } }, ada)).status, 200);
  assert.equal((await fetchOnOrigin(url)).status, 404);
});

test(`${database}: the Site write transaction rechecks audience grants and program policy after preparation`, async (context) => {
  let gate: (() => Promise<void>) | undefined;
  const { person, app, capability, call, database: storage } = await server(context, database, async () => {
    const wait = gate; gate = undefined; await wait?.();
  });
  type Response = Awaited<ReturnType<typeof capability>>;
  async function withdraw(start: () => Promise<Response>, change: () => Promise<Response>) {
    function signal() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { resolve, promise };
    }
    const parked = signal(), resume = signal();
    gate = async () => { parked.resolve(); await resume.promise; };
    const request = start();
    try {
      await Promise.race([parked.promise, request.then((early) => assert.fail(`Expected a pending write; got ${early.status}: ${JSON.stringify(early.body)}`))]);
      const result = await change();
      assert.equal(result.status, 200, JSON.stringify(result.body));
    } finally { resume.resolve(); }
    const denied = await request;
    assert.ok([403, 404].includes(denied.status), JSON.stringify(denied.body));
  }
  const ada = await person("ada", "member"), grace = await person("grace", "member"), admin = await person("hedy", "admin");
  const subject = { kind: "user", id: "grace" };
  const site = (await capability("sites.project.create", { name: "Guarded Site" }, ada)).body.id;
  const grant = (id: string, role: string) => capability("drive.access.grant", { id, subject, role }, ada);
  assert.equal((await grant(site, "editor")).status, 200);
  const upload = async (name: string, mediaType: string, bytes: string) => {
    const made = await call("POST", "/workspace-api/files", { kind: "upload", name, parentId: null, mediaType, size: Buffer.byteLength(bytes) }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id: string = made.body.id;
    assert.equal((await call("PUT", `/workspace-api/files/${id}/bytes`, Buffer.from(bytes), { ...ada, "content-type": "application/octet-stream" })).status, 200);
    assert.equal((await grant(id, "viewer")).status, 200);
    return id;
  };
  const bytes = "<svg>new revision</svg>", digest = createHash("sha256").update(bytes).digest("hex");
  const image = await upload("photo.svg", "image/svg+xml", bytes);
  const manifest = await upload("draft.ndjson", "application/x-ndjson", JSON.stringify({ path: "photo.svg", driveFile: image }));
  const update = () => capability("sites.draft.update", { site, baseVersion: 1, upload: manifest }, grace);
  const revoke = (id: string) => capability("drive.access.revoke", { id, subject }, ada);
  await withdraw(update, () => revoke(site));
  assert.equal((await grant(site, "editor")).status, 200);
  await withdraw(update, () => revoke(manifest));
  assert.equal((await grant(manifest, "viewer")).status, 200);
  await withdraw(update, () => revoke(image));
  assert.equal((await storage.sites.project("default", site))?.version, 1);
  assert.equal(await storage.sites.retainedFile("default", site, image, digest), undefined);
  const first = await capability("sites.release.publish", { site }, ada);
  assert.equal(first.status, 200);
  const program = await app("Editorial agent", ada);
  const setting = (value: boolean, expectedVersion: number) => capability("admin.setting.change", { key: "sites.programsPublish", value, expectedVersion }, admin);
  assert.equal((await setting(true, 0)).status, 200);
  await withdraw(() => capability("sites.release.publish", { site }, program.headers), () => setting(false, 1));
  assert.equal((await capability("sites.access.grant", { site, subject, role: "editor" }, ada)).status, 200);
  await withdraw(() => capability("sites.release.restore", { site, release: first.body.release.id }, grace),
    () => capability("sites.access.revoke", { site, subject }, ada));
  assert.equal((await storage.sites.releases("default", site)).length, 1);
});

test(`${database}: resource links in released metadata follow the caller's current access`, async (context) => {
  const { capability, person, call, frame } = await server(context, database);
  const owner = await person("owner", "member");
  const reader = await person("reader", "member");
  const { id: accessible } = (await capability("drive.folder.create", { name: "Handbooks" }, owner)).body;
  const { id: hidden } = (await capability("drive.folder.create", { name: "Budget" }, owner)).body;
  const { id: site } = (await capability("sites.project.create", { name: "Directory" }, owner)).body;
  const navigation = [
    { label: "Home", target: { page: "index.html" } },
    { label: "Handbooks", target: { resource: { workspace: "default", type: "drive.file", id: accessible } } },
    { label: "Budget", target: { resource: { workspace: "default", type: "drive.file", id: hidden } } },
    { label: "Other organization", target: { resource: { workspace: "other", type: "drive.file", id: accessible } } },
  ];
  assert.equal((await capability("sites.draft.update", { site, baseVersion: 1, settings: { navigation } }, owner)).status, 200);
  const grant = { subject: { kind: "user", id: "reader" }, role: "viewer" };
  await capability("drive.access.grant", { id: accessible, ...grant }, owner);
  await capability("sites.access.grant", { site, ...grant }, owner);
  await capability("sites.release.publish", { site }, owner);
  assert.deepEqual((await capability("sites.project.get", { site }, owner)).body.navigation, navigation);
  assert.deepEqual((await frame({ site, version: 2 }, owner)).body.info.navigation, navigation.slice(0, 3));
  assert.deepEqual((await capability("sites.project.get", { site }, reader)).body.navigation, navigation.slice(0, 2));
  const opened = (await frame({ site }, reader)).body;
  assert.deepEqual(opened.info.navigation, navigation.slice(0, 2));
  const info = () => call("POST", "/workspace-api/sites/frame-info", { site, ticket: new URL(opened.url).pathname.split("/")[2] }, reader);
  assert.deepEqual((await info()).body.navigation, navigation.slice(0, 2));
  await capability("drive.access.revoke", { id: accessible, subject: grant.subject }, owner);
  assert.deepEqual((await info()).body.navigation, navigation.slice(0, 1));
  assert.deepEqual((await frame({ site }, reader)).body.info.navigation, navigation.slice(0, 1));
  assert.deepEqual((await capability("sites.project.get", { site }, reader)).body.navigation, navigation.slice(0, 1));
});

test(`${database}: saving cell markup keeps the draft when the agent cannot request a binding`, async (context) => {
  const { capability, person, app, tool } = await server(context, database, undefined, {
    decide: (caller, definition) => definition.id === "sites.proposal.create"
      ? Promise.resolve({ decision: "forbidden", rule: { key: "proposals", level: "organization" }, because: "Binding proposals are disabled for this agent." })
      : defaultAgentPolicy.decide(caller, definition),
  });
  const owner = await person("ada", "member");
  const agent = await app("Builder", owner);
  const draft = await tool("sites_project_create", { name: "Quote", files: [{ path: "index.html", content: '<output data-univer-cell-text="book:sheet:B3"></output>' }] }, agent.headers);
  assert.equal(draft.error, false, String(draft.body));
  assert.deepEqual(draft.body.cellProposals, { pending: 0, skipped: 1 });
  assert.deepEqual((await capability("sites.proposal.list", { site: draft.body.id }, owner)).body, []);
});

test(`${database}: a proposal outage returns the committed Site and reports missing binding proposals`, async (context) => {
  let fail: "list" | "write" | undefined = "list";
  const { capability, person, app, tool } = await server(context, database, undefined, undefined, repository => ({
    ...repository,
    async proposals(workspace, site) {
      if (fail === "list") throw new Error("Proposal storage unavailable");
      return repository.proposals(workspace, site);
    },
    atomically(work) {
      return repository.atomically(store => work({ ...store, async putProposal(proposal) {
        if (fail === "write" && (proposal.content.target as { cell: string }).cell === "B4") throw new Error("Proposal write unavailable");
        return store.putProposal(proposal);
      } }));
    },
  }));
  const owner = await person("ada", "member");
  const agent = await app("Builder", owner);
  const files = [{ path: "index.html", content: '<output data-univer-cell-text="book:sheet:B3"></output><output data-univer-cell-text="book:sheet:B4"></output>' }];
  const draft = await tool("sites_project_create", { name: "Quote", files }, agent.headers);
  assert.equal(draft.error, false, String(draft.body));
  assert.equal(draft.body.version, 1);
  assert.deepEqual(draft.body.cellProposals, { pending: 0, skipped: 2 });
  assert.equal(draft.body.pendingBindings, undefined);
  const site = draft.body.id;
  fail = "write";
  const updated = await capability("sites.draft.update", { site, baseVersion: 1, files }, owner);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, 2);
  assert.deepEqual(updated.body.cellProposals, { pending: 1, skipped: 1 });
  fail = undefined;
  assert.equal((await capability("sites.proposal.list", { site }, owner)).body.length, 1);
  const retried = await capability("sites.draft.update", { site, baseVersion: updated.body.version, files }, owner);
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body.cellProposals, { pending: 2, skipped: 0 });
  assert.equal((await capability("sites.proposal.list", { site }, owner)).body.length, 2);
});

test(`${database}: proposals from agents change nothing until a person accepts them (SAT-14 step 3)`, async (context) => {
  const { capability, person, app, tool, mcp } = await server(context, database);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const site = (await capability("sites.project.create", { name: "Handbook" }, ada)).body.id as string;
  const agent = await app("Claude", ada);
  const catalog = await mcp("tools/list", {}, agent.headers, "/workspace-api/mcp?toolsets=sites");
  const proposalTool = catalog.body.result.tools.find((entry: { name: string }) => entry.name === "sites_proposal_create");
  const bindingInput = proposalTool.inputSchema.properties.content.anyOf.find((variant: { title: string }) => variant.title === "binding");
  assert.deepEqual(bindingInput.required, ["name", "source", "target"]);
  assert.ok(bindingInput.properties.target.properties.range);
  const proposed = await tool("sites_proposal_create", {
    site, kind: "navigation", note: "Two pages people look for",
    content: { items: [{ label: "Home", target: { page: "index.html" } }, { label: "Policies", target: { url: "https://example.com/policies" } }] },
  }, agent.headers);
  assert.equal(proposed.error, false, String(proposed.body));
  assert.equal(proposed.body.state, "open");
  assert.equal(proposed.body.via, "Claude");
  assert.deepEqual((await capability("sites.project.get", { site }, ada)).body.navigation, [], "nothing changes before it is accepted");
  assert.equal((await tool("sites_proposal_create", { site, kind: "navigation", content: { items: [{ label: "", target: {} }] } }, agent.headers)).error, true);
  // A binding is proposed as sites.binding.create takes it, without data; it is made when a person who may read the sheet accepts it
  // (apps/api/src/sites-bindings.test.ts). One that points at a file the person cannot read is refused when accepted.
  assert.equal((await tool("sites_proposal_create", { site, kind: "binding", content: { source: "catalog", sheet: "Inventory" } }, agent.headers)).error, true);
  assert.equal((await tool("sites_proposal_create", { site, kind: "binding", content: { name: "stock", source: "catalog", target: { name: "n" }, records: [["Laptop"]] } }, agent.headers)).error, true);
  const stock = { name: "stock", source: "catalog" };
  for (const target of ["A1:B3", {}, { range: "A1:B3", table: "parts" }]) {
    assert.equal((await tool("sites_proposal_create", { site, kind: "binding", content: { ...stock, target } }, agent.headers)).error, true);
  }
  const binding = await tool("sites_proposal_create", { site, kind: "binding", content: { ...stock, target: { range: "A1:B3" } } }, agent.headers);
  assert.equal(binding.error, false);
  assert.equal((await capability("sites.proposal.accept", { proposal: binding.body.id }, ada)).status, 403);
  assert.equal((await capability("sites.proposal.reject", { proposal: binding.body.id }, ada)).status, 200);
  assert.equal((await tool("sites_proposal_accept", { proposal: proposed.body.id }, agent.headers)).error, true);
  // Someone who cannot edit the draft cannot accept it.
  assert.equal((await capability("sites.proposal.accept", { proposal: proposed.body.id }, grace)).status, 404);
  const accepted = await capability("sites.proposal.accept", { proposal: proposed.body.id }, ada);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.state, "accepted");
  assert.equal(accepted.body.decidedBy.id, "ada");
  const after = await capability("sites.project.get", { site }, ada);
  assert.equal(after.body.version, accepted.body.version);
  assert.deepEqual(after.body.navigation.map((item: { label: string }) => item.label), ["Home", "Policies"]);
  assert.equal((await capability("sites.proposal.accept", { proposal: proposed.body.id }, ada)).status, 409);
  const branding = await capability("sites.proposal.create", { site, kind: "branding", content: { theme: { name: "Level" } } }, ada);
  const rejected = await capability("sites.proposal.reject", { proposal: branding.body.id }, ada);
  assert.equal(rejected.body.state, "rejected");
  assert.equal((await capability("sites.project.get", { site }, ada)).body.theme.name, "Simple");
  assert.deepEqual((await capability("sites.proposal.list", { site, state: "open" }, ada)).body, []);
});

}

test("without an origin, Sites only show a bundled example to an authorized editor who requests it", async (context) => {
  const { capability, person, call } = await accountsServer(context);
  const ada = await person("ada", "member");
  const site = (await capability("sites.project.create", { name: "Plain" }, ada)).body.id as string;
  const refused = await call("POST", "/workspace-api/sites/frame", { site, version: 1 }, ada);
  assert.equal(refused.status, 503);
  assert.match(refused.body.message, /WORKSPACE_SITES_ORIGIN/);
  const example = { site, version: 1, allowStarter: true };
  const result = await call("POST", "/workspace-api/sites/frame", example, ada);
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body), ["starter"]);
  assert.equal((await call("POST", "/workspace-api/sites/frame", { site, allowStarter: true }, ada)).status, 503);
  assert.equal((await call("POST", "/workspace-api/sites/frame", { ...example, page: "other.html" }, ada)).status, 503);
  const other = await person("other", "member");
  assert.equal((await call("POST", "/workspace-api/sites/frame", example, other)).status, 404);
  const changed = await capability("sites.draft.update", { site, baseVersion: 1, put: [{ path: "index.html", content: "<h1>Edited</h1>" }] }, ada);
  assert.equal(changed.status, 200);
  assert.equal((await call("POST", "/workspace-api/sites/frame", { ...example, version: 2 }, ada)).status, 503);
  assert.equal((await capability("sites.release.publish", { site }, ada)).status, 503);
});
