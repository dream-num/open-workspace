import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSkills, EXEMPTIONS, exemptionProblems, RUNBOOK_RULES, RUNBOOK_SECTIONS, skillProblems, uncoveredItems } from "./skills.mjs";

// The check of the skills in `pnpm check` (X9): what a skill names must exist, its frontmatter be complete, a runbook
// for administrators have its parts, none empty, steps that name what they call or set, and its rules under its Rules;
// and every setting and administrative capability is named by a runbook for administrators, or exempted with a reason.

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
  const body = "Read `capability:identity.platform.installation.list`.";
  const unordered = skill({ text: runbook(body).replace("## Verify", "## Later").replace("## Check first", `## Verify\n\n${body}\n\n## Check first`) });
  assert.deepEqual(skillProblems(unordered, known), [`slack: skills/admin-slack: its sections come in the order ${RUNBOOK_SECTIONS.join(", ")}`]);
  const ruleless = skill({ text: runbook(body).replace(RUNBOOK_RULES[0], "Be careful.") });
  assert.deepEqual(skillProblems(ruleless, known), [`slack: skills/admin-slack: a skill for administrators states the rule ${RUNBOOK_RULES[0]} under its Rules`]);
  const missing = skill({ text: "## Rules\n\n" + RUNBOOK_RULES.join("\n") });
  assert.match(skillProblems(missing, known)[0], /it lacks Check first, Steps, Outside the workspace, Verify, When it fails, Undo$/);
  // A skill for everyone is guidance, not a runbook: it needs no sections.
  const everyone = { ...skill(), audience: "everyone", frontmatter: { ...skill().frontmatter, metadata: { version: "1.0.0", audience: "everyone" } }, text: "Find before you write." };
  assert.deepEqual(skillProblems(everyone, known), []);
});

test("a placeholder is not a runbook: empty sections, steps that name nothing, and rules outside the Rules are refused", () => {
  // The headings and the rule lines with nothing under the rest.
  const empty = RUNBOOK_SECTIONS.map((section) => `## ${section}\n\n${section === "Rules" ? RUNBOOK_RULES.join("\n") : ""}\n`).join("\n");
  assert.deepEqual(skillProblems(skill({ text: empty }), known).map((problem) => problem.replace("slack: skills/admin-slack: ", "")),
    RUNBOOK_SECTIONS.slice(1).map((section) => `its section ${section} is empty`));
  // Words in every section, and steps that call and set nothing.
  const vague = runbook("Set it up as needed.");
  assert.deepEqual(skillProblems(skill({ text: vague }), known), ["slack: skills/admin-slack: its Steps name no `capability:` and no `setting:`: a runbook's steps are what an agent calls and sets"]);
  // The rules written somewhere else in the file do not count: they are stated under Rules.
  const moved = runbook("Read `capability:identity.platform.installation.list`.").replace(RUNBOOK_RULES.join("\n"), "Be careful.") + "\n" + RUNBOOK_RULES.join("\n") + "\n";
  assert.deepEqual(skillProblems(skill({ text: moved }), known), RUNBOOK_RULES.map((rule) => `slack: skills/admin-slack: a skill for administrators states the rule ${rule} under its Rules`));
});

const capabilities = [
  { id: "chat.admin.overview.get", module: "chat", administrative: true },
  { id: "outbound.sender.get", module: "outbound", administrative: true },
  { id: "drive.file.list", module: "drive" },
  { id: "identity.platform.installation.list", module: "identity", administrative: true },
];
const settings = [
  { key: "chat.retention", part: "chat", variable: "WORKSPACE_CHAT_RETENTION" },
  { key: "identity.platform.linkLifetimeMinutes", part: "identity", variable: "WORKSPACE_IDENTITY_PLATFORM_LINK_LIFETIME_MINUTES" },
  { key: "todos.reminder", part: "todos", variable: "WORKSPACE_TODOS_REMINDER" },
];
const server = (skills, extra = {}) => ({
  version: "1.0.0", skills, capabilities, variables: ["WORKSPACE_S3_BUCKET", "WORKSPACE_URL"],
  settings, ...extra,
});
const named = (part, name, text, audience = "administrators") => ({
  name, part, audience, frontmatter: { name, description: "A runbook.", metadata: { version: "1.0.0", audience } }, text,
});
const items = (entries) => entries.map((entry) => [entry.part, [...entry.settings, ...entry.capabilities]]);

test("every setting and administrative capability no runbook for administrators names fails the check, by part and item", () => {
  // Slack's runbook names identity's two items; nothing names chat's, outbound's or todos'.
  assert.deepEqual(items(uncoveredItems([skill()], capabilities, settings, {})), [
    ["chat", ["chat.retention", "chat.admin.overview.get"]],
    ["outbound", ["outbound.sender.get"]],
    ["todos", ["todos.reminder"]],
  ]);
  const { problems } = checkSkills(server([skill()]), {});
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^chat: no runbook for administrators names setting:chat\.retention, capability:chat\.admin\.overview\.get: name each in the runbook that sets it up, or exempt it with its reason in scripts\/skills\.mjs \(EXEMPTIONS\)$/);
  // Named with their marks by runbooks for administrators, of the part or of another, they are covered.
  const chat = named("chat", "admin-chat", runbook("Read `capability:chat.admin.overview.get`; set `setting:chat.retention`."));
  const mail = named("notifications", "admin-mail", runbook("Read `capability:outbound.sender.get`; set `setting:todos.reminder`."));
  assert.deepEqual(checkSkills(server([skill(), chat, mail]), {}).problems, []);
});

test("a skill for everyone, a variable named in prose and a part's own runbook that names none of its items cover nothing", () => {
  const forEveryone = named("chat", "chat-guide", "Read `capability:chat.admin.overview.get` and set `setting:chat.retention`.", "everyone");
  const inProse = named("notifications", "admin-mail", runbook("Read `capability:outbound.sender.get`. On the machine, WORKSPACE_TODOS_REMINDER sets the reminder."));
  const ownButEmpty = named("chat", "admin-chat", runbook("Read `capability:identity.platform.installation.list`."));
  assert.deepEqual(items(uncoveredItems([skill(), forEveryone, inProse, ownButEmpty], capabilities, settings, {})), [
    ["chat", ["chat.retention", "chat.admin.overview.get"]],
    ["todos", ["todos.reminder"]],
  ]);
});

test("an item is exempted only with its reason, and an exemption that is no longer true is refused", () => {
  const exemptions = { todos: { "todos.reminder": "A person's own setting, chosen in their own settings." }, outbound: { "outbound.sender.get": "A read anyone may make, so it needs no runbook." } };
  const chat = named("chat", "admin-chat", runbook("Read `capability:chat.admin.overview.get`; set `setting:chat.retention`."));
  assert.deepEqual(checkSkills(server([skill(), chat]), exemptions).problems, []);
  const stale = {
    todos: { "todos.reminder": "Short." },
    chat: { "chat.retention": "Exempted while a runbook names it after all." },
    drive: { "drive.file.list": "Not an administrative capability, so not one to exempt." },
  };
  assert.deepEqual(exemptionProblems([skill(), chat], capabilities, settings, stale), [
    "todos: the exemption of todos.reminder says why in a sentence",
    "chat: chat.retention is exempted and a runbook names it: remove the exemption",
    "drive: the exemption of drive.file.list names nothing drive declares as a setting or an administrative capability",
  ]);
  // The workspace's own list holds a reason for each item.
  for (const [part, listed] of Object.entries(EXEMPTIONS)) for (const [id, reason] of Object.entries(listed)) assert.ok(reason.length >= 20, `${part}: ${id}`);
});
