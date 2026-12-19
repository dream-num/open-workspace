import assert from "node:assert/strict";
import { test } from "node:test";
import admin from "../modules/admin/client/messages.ts";
import adminChinese from "../modules/admin/client/messages.zh-CN.ts";
import { localizeStarter } from "../modules/approvals/client/starters.ts";
import { savedStarterText, starterChain, starterChoice, starterSchema, starterSummary } from "../platform/core/src/approval-starters.ts";
import { STARTER_PACKS } from "../platform/core/src/starter-packs.ts";
import { flowTemplates } from "../modules/automation/server/draft.ts";
import flows from "../modules/automation/client/messages.zh-CN.ts";
import { formTemplates } from "../modules/forms/contracts/templates.ts";
import forms from "../modules/forms/client/messages.zh-CN.ts";
import { localTemplate, officeStarters } from "../modules/office/client/templates.ts";
import { siteStarters } from "../modules/sites/client/starter-titles.ts";
import { applyLocale, getLocale, missingMessages, registerMessages, translateText } from "../platform/client-core/src/i18n/index.ts";
import { approvalStarterTemplates } from "../platform/core/src/approvals.ts";
import { brandImages } from "../platform/server-core/src/config/brand.ts";
import { catalogProblems } from "./message-catalogs.ts";

test("paired catalogs reject missing, blank, orphaned and incompatible messages (GLB-021)", async () => {
  const source = { "app.notice": "{named, select, yes {Hello {name}} other {Hello}}" };
  assert.deepEqual(await catalogProblems({ hello: "Hello" }, { hello: "你好" }), ["hello: expected a namespaced message id"]);
  assert.deepEqual(await catalogProblems(source, {}), ["app.notice: missing"]);
  assert.deepEqual(await catalogProblems({}, { "app.notice": "你好" }), ["app.notice: not in the source catalog"]);
  assert.deepEqual(await catalogProblems({ "app.empty": "Empty" }, { "app.empty": "  " }), ["app.empty: empty zh-CN message"]);
  assert.deepEqual(await catalogProblems(source, { "app.notice": "你好，{name}" }), ["app.notice: arguments differ (-named)"]);
  assert.deepEqual(await catalogProblems(source, {
    "app.notice": "{named, select, yes {你好，{name}} other {你好}}",
    "app.template.first.name": "第一个模板",
  }), []);
});

test("every brand image has labels for its preview and controls in both languages (U4)", () => {
  for (const slot of brandImages) {
    for (const suffix of ["", "Hint", "Current", "File", "Remove"]) {
      const id = `admin.brand.${slot}${suffix}`;
      assert.ok(admin[id]?.trim(), id);
      assert.match(adminChinese[id] ?? "", /\p{Script=Han}/u, id);
    }
  }
});

test("every form, flow and approval starter has a Chinese gallery entry (GLB-024)", () => {
  function check(catalog, prefix, fields) {
    for (const field of fields) {
      const id = `${prefix}.${field}`;
      assert.match(catalog[id] ?? "", /\p{Script=Han}/u, id);
    }
  }
  for (const { id } of formTemplates) check(forms, `forms.template.form.${id}`, ["name", "subtitle"]);
  for (const { id, steps } of flowTemplates) {
    check(flows, `flows.template.${id}`, ["name", "description", ...steps.map((_, index) => `step${index + 1}`)]);
  }
  for (const starter of approvalStarterTemplates) {
    const summary = starterSummary(starter, "zh-CN");
    assert.match(summary.name, /\p{Script=Han}/u);
    assert.match(summary.description, /\p{Script=Han}/u);
    assert.equal(localizeStarter(starter, "zh-CN").name, summary.name);
    assert.deepEqual(localizeStarter(starter, "en-US"), starter);
  }
});

test("every approval starter translates labels without changing stored choices or routing predicates", () => {
  const industry = STARTER_PACKS.flatMap(pack => pack.customApprovals ?? []);
  for (const item of industry) {
    for (const key of ["name", "description"]) {
      assert.equal(savedStarterText(item.slug, key, item[key].en, "zh-CN"), item[key]["zh-CN"]);
      assert.equal(savedStarterText(item.slug, key, "Custom wording", "zh-CN"), "Custom wording");
    }
  }
  const starters = [...approvalStarterTemplates, ...industry];
  for (const { slug, formSchema, chainSpec } of starters) {
    const before = structuredClone({ formSchema, chainSpec });
    const localized = starterSchema(slug, formSchema, "zh-CN");
    const translated = text => assert.match(text, /\p{Script=Han}/u, slug + " " + text);
    for (const field of localized.fields) {
      translated(field.label);
      if (field.description) translated(field.description);
      if (field.placeholder) translated(field.placeholder);
      for (const column of field.columns ?? []) translated(column.label);
      for (const option of field.options ?? []) {
        if (field.id !== formSchema.currencyFieldId) translated(starterChoice(slug, field, option, "zh-CN"));
        assert.equal(starterChoice(slug, field, option, "en-US"), option);
      }
      assert.deepEqual(field.options, formSchema.fields.find(f => f.id === field.id).options);
    }
    function checkNodes(nodes, source) {
      for (const [index, node] of nodes.entries()) {
        translated(node.label);
        assert.equal(node.id, source[index].id);
        if (node.kind !== "branch") continue;
        for (const [i, branch] of node.branches.entries()) {
          translated(branch.label);
          const original = source[index].branches[i];
          assert.deepEqual(branch.when, original.when);
          checkNodes(branch.steps, original.steps);
        }
        checkNodes(node.defaultSteps, source[index].defaultSteps);
      }
    }
    checkNodes(starterChain(slug, chainSpec, "zh-CN").nodes, chainSpec.nodes);
    assert.deepEqual({ formSchema, chainSpec }, before);
  }
});

test("the new gallery keeps the same English titles and subtitles in both catalogs", async () => {
  const office = (await import("../modules/office/client/messages.zh-CN.ts")).default;
  const sites = (await import("../modules/sites/client/messages.zh-CN.ts")).default;
  function check(catalog, module, kind, { id, name, subtitle }) {
    for (const [key, value] of Object.entries({ name, subtitle })) {
      const message = `${module}.template.${kind}.${id}.${key}`;
      assert.equal(catalog[message], value, message);
      assert.doesNotMatch(value, /\p{Script=Han}/u, message);
    }
  }
  for (const entry of officeStarters) check(office, "office", entry.kind, entry);
  for (const entry of siteStarters) check(sites, "sites", "site", entry);
  assert.equal(siteStarters.length, 20);
  for (const kind of ["doc", "smartdoc", "sheet", "slide", "board", "base", "pdf"]) {
    assert.equal(officeStarters.filter(entry => entry.kind === kind).length, 20, kind);
  }
});

test("Office starters and files using older template IDs resolve in Chinese", async t => {
  const initial = getLocale();
  t.after(() => applyLocale(initial));
  registerMessages("office", {
    "en-US": () => import("../modules/office/client/messages.ts"),
    "zh-CN": () => import("../modules/office/client/messages.zh-CN.ts"),
  });
  await applyLocale("zh-CN");
  const legacyIds = [
    "brief", "notes", "guidelines", "resume", "letter", "proposal", "weekly", "wiki", "onepager",
    "budget", "roadmap", "inventory", "todo", "schedule", "launch", "pitch", "workshop", "idea", "album",
  ];
  for (const id of legacyIds) {
    assert.ok(!officeStarters.some(entry => entry.id === id), id);
    const file = localTemplate(id, "zh-CN");
    assert.ok(file, id);
    translateText(`office.template.${file.kind}.${id}.name`, file.name);
    translateText(`office.template.${file.kind}.${id}.subtitle`, file.subtitle);
  }
  for (const { id, kind, name, subtitle } of officeStarters) {
    translateText(`office.template.${kind}.${id}.name`, name);
    translateText(`office.template.${kind}.${id}.subtitle`, subtitle);
    assert.ok(localTemplate(id, "zh-CN"), id);
  }
  assert.deepEqual(missingMessages("zh-CN").filter(({ id }) => id.startsWith("office.template.")), []);
});
