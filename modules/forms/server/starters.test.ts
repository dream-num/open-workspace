import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFormPath, formTemplates, localizeStarter, validateFormStructure } from "@open-workspace/forms-contracts";

test("each starter has its own artwork and palette and validates in both languages", () => {
  assert.equal(formTemplates.length, 20);
  assert.equal(new Set(formTemplates.map((form) => form.id)).size, formTemplates.length);
  assert.equal(new Set(formTemplates.map((form) => form.theme.accentColor)).size, formTemplates.length);
  for (const template of formTemplates) {
    assert.equal(template.theme.headerArtwork, template.id);
    for (const locale of ["en-US", "zh-CN"]) {
      const form = localizeStarter(template, locale);
      assert.deepEqual(validateFormStructure(form), [], template.id);
      if (template.id === "wedding-rsvp") {
        assert.deepEqual(evaluateFormPath(form, { "q-attend": "opt-1" }).visitedSectionIds, ["sec-main", "sec-details"]);
        assert.deepEqual(evaluateFormPath(form, { "q-attend": "opt-2" }).visitedSectionIds, ["sec-main"]);
      }
    }
  }
  const template = formTemplates[0];
  const validate = (headerArtwork: string | null) => validateFormStructure({ ...template, theme: { ...template.theme, headerArtwork } });
  assert.deepEqual(validate(null), []);
  assert.equal(validate("https://example.com/art.webp")[0].field, "theme.headerArtwork");
});

test("Chinese form starters translate the full draft without changing branching or quiz answers", () => {
  for (const template of formTemplates) {
    const original = structuredClone(template);
    const form = localizeStarter(template, "zh-CN");
    const texts = [form.name, form.description, form.postSubmit.confirmationMessage];
    for (const section of form.sections) texts.push(section.title, section.description ?? "");
    for (const q of form.questions) {
      texts.push(q.title);
      for (const items of [q.options, q.gridRows, q.gridColumns, q.lineItemColumns]) {
        for (const item of items ?? []) if (!["MCP", "FTP", "SMTP"].includes(item.label)) texts.push(item.label);
      }
      for (const label of [q.scaleMinLabel, q.scaleMaxLabel, q.quiz?.correctFeedback, q.quiz?.incorrectFeedback]) {
        if (label) texts.push(label);
      }
    }
    for (const text of texts) assert.match(text, /\p{Script=Han}/u, `${template.id}: ${text}`);
    if (template.id === "event-registration") {
      assert.deepEqual(evaluateFormPath(form, { "q-mode": "线上参会" }).visitedSectionIds, ["sec-main", "sec-remote"]);
      assert.deepEqual(evaluateFormPath(form, { "q-mode": "opt-inperson" }).visitedSectionIds, ["sec-main", "sec-inperson"]);
    }
    if (template.id === "knowledge-quiz") assert.deepEqual(form.questions[0].quiz?.correctAnswers, ["MCP"]);
    assert.deepEqual(template, original);
    assert.deepEqual(localizeStarter(template, "en-US"), original);
  }
});
