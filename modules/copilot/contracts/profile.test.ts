import assert from "node:assert/strict";
import { test } from "node:test";
import { fromAgentMd, INSTRUCTIONS_MAX, toAgentMd, type AgentProfileDocument } from "./profile.ts";

const profile: AgentProfileDocument = { protocol: 1, scope: "person", version: "3", owner: "ada", name: "Mochi", style: "concise", instructions: "Answer in short lists.\n\nCite the cells you used." };

test("an agent.md is written with its items in front matter and read back to the same values (COP-06)", () => {
  const text = toAgentMd(profile);
  assert.equal(text, "---\nprotocol: 1\nscope: person\nversion: 3\nowner: ada\nname: Mochi\nstyle: concise\n---\n\nAnswer in short lists.\n\nCite the cells you used.\n");
  assert.deepEqual(fromAgentMd(text), { values: { name: "Mochi", style: "concise", instructions: "Answer in short lists.\n\nCite the cells you used." }, problems: [] });
});

test("an agent.md without front matter is all instructions; what it gets wrong is said, never guessed", () => {
  assert.deepEqual(fromAgentMd("Be brief."), { values: { instructions: "Be brief." }, problems: [] });
  const read = fromAgentMd("---\nprotocol: 2\nstyle: shouty\nscopes: admin\ntools: all\nnot a pair\n---\nHello");
  assert.deepEqual(read.values, { instructions: "Hello" });
  assert.deepEqual(read.problems, [
    "This agent.md is of protocol 2; this workspace reads protocol 1.",
    "style is one of balanced, concise, detailed, friendly, formal, not \"shouty\".",
    "agent.md has no item scopes.",
    "agent.md has no item tools.",
    "This line of the front matter is not \"key: value\": not a pair",
  ]);
  const long = fromAgentMd("x".repeat(INSTRUCTIONS_MAX + 5));
  assert.equal(long.values.instructions?.length, INSTRUCTIONS_MAX);
  assert.equal(long.problems.length, 1);
});
