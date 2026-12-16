import assert from "node:assert/strict";
import { test } from "node:test";
import admin from "../modules/admin/client/messages.ts";
import adminChinese from "../modules/admin/client/messages.zh-CN.ts";
import { localizeStarter } from "../modules/approvals/client/starters.ts";
import approvals from "../modules/approvals/client/messages.zh-CN.ts";
import { flowTemplates } from "../modules/automation/server/draft.ts";
import flows from "../modules/automation/client/messages.zh-CN.ts";
import { formTemplates } from "../modules/forms/contracts/templates.ts";
import forms from "../modules/forms/client/messages.zh-CN.ts";
import { localTemplate, templates } from "../modules/office/client/templates.ts";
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
    check(flows, `flows.approvalStarter.${starter.slug}`, ["name", "description"]);
    localizeStarter(starter, id => {
      assert.ok(approvals[id]?.trim(), id);
      return approvals[id];
    });
  }
});

test("all Office template titles, document lines, cells and slides have Chinese entries", async t => {
  const initial = getLocale();
  t.after(() => applyLocale(initial));
  registerMessages("office", {
    "en-US": () => import("../modules/office/client/messages.ts"),
    "zh-CN": () => import("../modules/office/client/messages.zh-CN.ts"),
  });
  await applyLocale("zh-CN");
  for (const { id, kind, name, subtitle } of templates) {
    translateText(`office.template.${kind}.${id}.name`, name);
    translateText(`office.template.${kind}.${id}.subtitle`, subtitle);
    assert.ok(localTemplate(id, "zh-CN"), id);
  }
  assert.deepEqual(missingMessages("zh-CN").filter(({ id }) => id.startsWith("office.template.")), []);
});
