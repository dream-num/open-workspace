import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { capabilitiesNamed, mayAdminister, serverSkills, settingsNamed, skillText } from "./server-skills.ts";

/* The registry of the server's skills (X9, AGF-018): each part adds its folder, and a skill for administrators exists only for those who administer. */

const skill = (name: string, audience: string, body = "Body.") =>
  `---\nname: ${name}\ndescription: "What ${name} is for."\nmetadata:\n  version: "{{version}}"\n  audience: ${audience}\n---\n\n${body}\n`;

/** A part's folder of skills, as a module keeps them beside its code. */
function folder(context: TestContext, skills: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "workspace-skills-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "SKILL.md"), text);
  }
  return pathToFileURL(`${root}/`);
}

const member = { role: "member" as const, scopes: ["read" as const, "write" as const] };
const admin = { role: "admin" as const, scopes: ["read" as const] };
const deployment = { role: "member" as const, scopes: ["read" as const, "admin" as const] };

test("parts add their skills, each with the server's version, and no list is kept anywhere else", (context) => {
  const skills = serverSkills("2.0.0");
  const windowsFile = skill("core", "everyone", "Open Workspace {{version}}.").replaceAll("\n", "\r\n");
  skills.add("mcp", folder(context, { core: windowsFile }));
  skills.add("slack", folder(context, { "admin-slack": skill("admin-slack", "administrators") }));
  assert.deepEqual(skills.all().map((each) => [each.name, each.part, each.audience]), [["admin-slack", "slack", "administrators"], ["core", "mcp", "everyone"]]);
  const core = skills.find("core", member)!;
  assert.match(core.text, /Open Workspace 2\.0\.0\./);
  assert.deepEqual(core.frontmatter.metadata, { version: "2.0.0", audience: "everyone" });
});

test("a skill for administrators is told only to an owner or admin, or a caller with the deployment's administration", (context) => {
  const skills = serverSkills("1.0.0");
  skills.add("mcp", folder(context, { core: skill("core", "everyone") }));
  skills.add("models", folder(context, { "admin-models": skill("admin-models", "administrators") }));
  assert.deepEqual(skills.for(member).map((each) => each.name), ["core"]);
  assert.equal(skills.find("admin-models", member), undefined);
  assert.equal(skills.find("admin-models", { role: "guest", scopes: ["read"] }), undefined);
  // A service account without administration stands as a guest; with it, as an admin (identity's service accounts).
  for (const reader of [admin, { role: "owner" as const, scopes: [] }, deployment]) {
    assert.ok(mayAdminister(reader));
    assert.deepEqual(skills.for(reader).map((each) => each.name), ["admin-models", "core"]);
    assert.equal(skills.find("admin-models", reader)?.name, "admin-models");
  }
  // An app acting for an owner or an administrator stands as one only when its grant gives it administration.
  const through = { client: "assistant", name: "Assistant", grant: "g1" };
  for (const reader of [{ ...admin, delegation: through }, { role: "owner" as const, scopes: [], delegation: through }, { ...deployment, delegation: through }]) {
    assert.equal(mayAdminister(reader), false);
    assert.deepEqual(skills.for(reader).map((each) => each.name), ["core"]);
    assert.equal(skills.find("admin-models", reader), undefined);
    assert.ok(mayAdminister({ ...reader, delegation: { ...through, administer: true } }));
  }
  assert.equal(mayAdminister({ ...member, delegation: { ...through, administer: true } }), false, "the grant gives what its person may, and no more");
});

test("a skill whose frontmatter is not complete, or whose name another part has, stops the server with the reason", (context) => {
  const skills = serverSkills("1.0.0");
  assert.throws(() => skills.add("mail", folder(context, { "admin-mail": skill("admin-mail", "people") })), /mail: skills\/admin-mail\/SKILL\.md: metadata\.audience says who it is for: everyone or administrators\./);
  assert.throws(() => skills.add("mail", folder(context, { "admin-mail": skill("other", "everyone") })), /it names itself other: a skill's name is its folder's/);
  assert.throws(() => skills.add("mail", folder(context, { mail: "---\nname: mail\ndescription: x\nmetadata:\n  audience: everyone\n---\n" })), /metadata\.version is "\{\{version\}\}"/);
  assert.throws(() => skills.add("mail", folder(context, { Mail: skill("Mail", "everyone") })), /lower case letters, digits and single hyphens/);
  assert.throws(() => skills.add("mail", folder(context, { mail: "no frontmatter" })), /starts with its frontmatter/);
  skills.add("mcp", folder(context, { core: skill("core", "everyone") }));
  assert.throws(() => skills.add("drive", folder(context, { core: skill("core", "everyone") })), /drive: the skill core is mcp's already/);
  assert.throws(() => skills.add("drive", new URL("file:///nowhere/at/all/")), /drive adds skills from \/nowhere\/at\/all\/, which is not there/);
});

test("a skill names capabilities as each way in has them, and settings by their keys", () => {
  const text = "Read `capability:identity.platform.installation.list`, then set `setting:outbound.smtp.host` and `setting:authorization.minimum.take_out`. `capability:knowledge.search` too.";
  assert.deepEqual(capabilitiesNamed(text), ["identity.platform.installation.list", "knowledge.search"]);
  assert.deepEqual(settingsNamed(text), ["outbound.smtp.host", "authorization.minimum.take_out"]);
  assert.equal(skillText(text, "mcp"), "Read `identity_platform_installation_list`, then set `outbound.smtp.host` and `authorization.minimum.take_out`. `knowledge_search` too.");
  assert.equal(skillText(text, "http"), "Read `identity.platform.installation.list`, then set `outbound.smtp.host` and `authorization.minimum.take_out`. `knowledge.search` too.");
  assert.match(skillText(text, "cli"), /^Read `open-workspace identity platform installation list`/);
});
