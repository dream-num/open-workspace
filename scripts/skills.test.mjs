import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSkills, RUNBOOK_RULES, RUNBOOK_SECTIONS, skillProblems, uncoveredParts } from "./skills.mjs";

// The check of the skills in `pnpm check` (X9): what a skill names must exist, its frontmatter be complete, a runbook
// for administrators have its parts and rules; a part with something to configure and no runbook fails it.

const runbook = (body) => [
  ...RUNBOOK_SECTIONS.map((section) => `## ${section}\n\n${section === "Rules" ? RUNBOOK_RULES.join("\n") : body}\n`),
].join("\n");
const skill = (overrides = {}) => ({
  name: "admin-slack", part: "slack", audience: "administrators",
  frontmatter: { name: "admin-slack", description: "Setting up Slack.", metadata: { version: "1.0.0", audience: "administrators" } },
  text: runbook("Read `capability:identity.platform.installation.list`; set `setting:identity.platform.linkLifetimeMinutes`; on the machine `WORKSPACE_URL`, and the `WORKSPACE_S3_` variables."),
  ...overrides,
});
const known = {
  version: "1.0.0",
  capabilities: new Set(["identity.platform.installation.list", "outbound.sender.get"]),
  settings: new Set(["identity.platform.linkLifetimeMinutes", "outbound.route"]),
  variables: new Set(["WORKSPACE_URL", "WORKSPACE_S3_BUCKET"]),
};

test("a complete runbook that names what exists breaks no rule", () => {
  assert.deepEqual(skillProblems(skill(), known), []);
});

test("a capability, a setting or a variable that does not exist is named, as is one named without its mark", () => {
  const text = runbook("Call `capability:identity.platform.nope`, set `setting:outbound.nope`, export `WORKSPACE_NOPE`, then `outbound.sender.get` and `outbound.route`.");
  assert.deepEqual(skillProblems(skill({ text }), known), [
    "slack: skills/admin-slack: it names the capability identity.platform.nope, which the catalog does not have",
    "slack: skills/admin-slack: it names the setting outbound.nope, which no part declares",
    "slack: skills/admin-slack: it names the variable WORKSPACE_NOPE, which is no setting's and which no optional service documents",
    "slack: skills/admin-slack: it names the capability outbound.sender.get without its mark: write `capability:outbound.sender.get`",
    "slack: skills/admin-slack: it names the setting outbound.route without its mark: write `setting:outbound.route`",
  ]);
});

test("an incomplete frontmatter, and a runbook without its parts or its rules, are refused", () => {
  const frontmatter = { name: "other", description: "", metadata: { version: "0.9.0", audience: "admins" } };
  assert.deepEqual(skillProblems(skill({ frontmatter, text: "## Steps\n\nNothing." }), known).map((problem) => problem.replace("slack: skills/admin-slack: ", "")), [
    "its frontmatter names it other: a skill's name is its folder's",
    "its frontmatter needs a description: what it is for and when to read it",
    'metadata.version is "{{version}}": a skill is written for the server version it comes with',
    "metadata.audience says who it is for: everyone or administrators",
  ]);
  const unordered = skill({ text: runbook("x").replace("## Verify", "## Later").replace("## Check first", "## Verify\n\nx\n\n## Check first") });
  assert.deepEqual(skillProblems(unordered, known), [`slack: skills/admin-slack: its sections come in the order ${RUNBOOK_SECTIONS.join(", ")}`]);
  const ruleless = skill({ text: runbook("x").replace(RUNBOOK_RULES[0], "Be careful.") });
  assert.deepEqual(skillProblems(ruleless, known), [`slack: skills/admin-slack: a skill for administrators states the rule ${RUNBOOK_RULES[0]}`]);
  const missing = skill({ text: "## Rules\n\n" + RUNBOOK_RULES.join("\n") });
  assert.match(skillProblems(missing, known)[0], /it lacks Check first, Steps, Outside the workspace, Verify, When it fails, Undo$/);
  // A skill for everyone is guidance, not a runbook: it needs no sections.
  const everyone = { ...skill(), audience: "everyone", frontmatter: { ...skill().frontmatter, metadata: { version: "1.0.0", audience: "everyone" } }, text: "Find before you write." };
  assert.deepEqual(skillProblems(everyone, known), []);
});

test("parts with settings or administration and no runbook fail the check; a part another part's runbook covers does not", () => {
  const capabilities = [
    { id: "chat.admin.overview.get", module: "chat", administrative: true },
    { id: "outbound.sender.get", module: "outbound", administrative: true },
    { id: "drive.file.list", module: "drive" },
  ];
  const settings = [{ key: "chat.retention", part: "chat" }, { key: "identity.platform.linkLifetimeMinutes", part: "identity" }, { key: "todos.x", part: "todos" }];
  // Slack's skill names identity's setting; outbound's capability is named by none, and outbound ships none.
  assert.deepEqual(uncoveredParts([skill()], capabilities, settings), [
    { part: "chat", settings: ["chat.retention"], capabilities: ["chat.admin.overview.get"] },
    { part: "outbound", settings: [], capabilities: ["outbound.sender.get"] },
    { part: "todos", settings: ["todos.x"], capabilities: [] },
  ]);
  const server = (skills) => ({
    version: "1.0.0", skills, capabilities: [...capabilities, { id: "identity.platform.installation.list", module: "identity" }],
    settings: [...settings.map((setting) => ({ ...setting, variable: `WORKSPACE_${setting.key.toUpperCase().replaceAll(".", "_")}` })), { key: "workspace.url", part: "workspace", variable: "WORKSPACE_URL" }],
    variables: ["WORKSPACE_S3_BUCKET"],
  });
  const asked = "and ships no runbook for them: write skills/<name>/SKILL.md beside its code and add the folder to the server's skills as it starts (SERVER_SKILLS), or name them in the runbook of the part they serve";
  assert.deepEqual(checkSkills(server([skill()])).problems, [
    `chat: it declares 1 setting, 1 administrative capability ${asked}`,
    `outbound: it declares 1 administrative capability ${asked}`,
    `todos: it declares 1 setting ${asked}`,
  ]);
  // A runbook of the part's own covers it, and so does another part's that names one of its settings (by its key or
  // its variable) or one of its administrative capabilities: then the check passes.
  const chat = skill({ name: "admin-chat", part: "chat", frontmatter: { ...skill().frontmatter, name: "admin-chat" } });
  const mail = skill({ name: "admin-mail", part: "notifications", frontmatter: { ...skill().frontmatter, name: "admin-mail" }, text: runbook("Read `capability:outbound.sender.get`; on the machine `WORKSPACE_TODOS_X`.") });
  assert.deepEqual(checkSkills(server([skill(), chat, mail])).problems, []);
});
