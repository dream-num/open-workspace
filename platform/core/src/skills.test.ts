import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionedSkills, readSkillMarkdown, skillMarkdown, skillProblem, skillSlug } from "./skills.ts";

test("a skill is written as a SKILL.md and read back whole (AGF-018, WSA-006)", () => {
  const skill = { name: "Weekly status in three bullets", description: "When asked to summarize a weekly status update.", instructions: "Write three bullets:\n\n- Done\n- Next\n- Blocked" };
  const text = skillMarkdown(skill);
  assert.match(text, /^---\nname: weekly-status-in-three-bullets\ndescription: "When asked to summarize a weekly status update."\nmetadata:\n  title: "Weekly status in three bullets"\n---\n/);
  assert.deepEqual(readSkillMarkdown(text), skill);
  // A SKILL.md written elsewhere, with no title, is named by its slug.
  assert.deepEqual(readSkillMarkdown("---\nname: brand-voice\ndescription: Our tone\n---\nBe plain."), { name: "brand-voice", description: "Our tone", instructions: "Be plain." });
  assert.throws(() => readSkillMarkdown("No frontmatter"), /frontmatter/);
  assert.equal(skillSlug("Café  au lait!"), "cafe-au-lait");
  assert.match(skillProblem({ name: "x", description: "", instructions: "y" }) ?? "", /line/);
  assert.equal(skillProblem(skill), undefined);
});

test("a prompt names a skill with @ and its name or slug, the longest name first, never inside a word", () => {
  const skills = [{ id: "a", name: "Weekly status" }, { id: "b", name: "Weekly status in three bullets" }, { id: "c", name: "Brand voice" }];
  assert.deepEqual(mentionedSkills("@weekly status in three bullets for this doc", skills).map((skill) => skill.id), ["b"]);
  assert.deepEqual(mentionedSkills("Use @Weekly status and @brand-voice.", skills).map((skill) => skill.id), ["a", "c"]);
  assert.deepEqual(mentionedSkills("mail ada@Brand voice", skills), []);
  assert.deepEqual(mentionedSkills("@Brand voices", skills), []);
});
