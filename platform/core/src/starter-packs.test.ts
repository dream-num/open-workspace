import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalStarterTemplates, validateApprovalFormStructure } from "./approvals.ts";
import { actConditionProblems, actTargetProblems, CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";
import { grantVocabularyProblems } from "./grant.ts";
import { SIMULATED_COMPANY } from "./simulated-company.ts";
import { skillProblem } from "./skills.ts";
import {
  localizeStarterPackText,
  previewStarterPack,
  STARTER_PACKS,
  starterPackById,
  starterPackCapabilities,
  starterPackComponents,
  starterPackEvents,
  starterPackIds,
  type StarterPackLocalizedText,
} from "./starter-packs.ts";

const BUILTIN_APPROVAL_SLUGS = new Set(approvalStarterTemplates.map((template) => template.slug));
const APPROVAL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,79}$/;
const EXISTING_10_IDS = [
  "blank",
  "small-team",
  "finance",
  "manufacturing",
  "engineering",
  "sales-support",
  "hr-admin",
  "legal-procurement",
  "retail-ops",
  "simulated-company",
] as const;
const NEW_INDUSTRY_6_IDS = [
  "consulting-agency",
  "marketing-brand",
  "logistics-supply",
  "construction-engineering",
  "healthcare-clinic",
  "education-training",
] as const;

function assertBilingual(text: StarterPackLocalizedText, label: string) {
  assert.ok(text.en.trim().length > 0, `${label}: missing English text`);
  assert.ok(text["zh-CN"].trim().length > 0, `${label}: missing zh-CN text`);
}

test("starter packs define all 16 unique enterprise packs with bilingual content", () => {
  assert.equal(STARTER_PACKS.length, 16);
  assert.deepEqual(
    STARTER_PACKS.map((pack) => pack.id),
    [...starterPackIds],
  );
  for (const id of [...EXISTING_10_IDS, ...NEW_INDUSTRY_6_IDS]) {
    assert.ok(starterPackById(id), `expected starter pack ${id}`);
  }

  for (const pack of STARTER_PACKS) {
    assert.equal(starterPackById(pack.id), pack);
    assertBilingual(pack.name, `${pack.id}.name`);
    assertBilingual(pack.tagline, `${pack.id}.tagline`);
    assertBilingual(pack.description, `${pack.id}.description`);
    assertBilingual(pack.audience, `${pack.id}.audience`);

    if (pack.id === "blank") {
      assert.deepEqual(pack.defaultComponents, []);
      assert.equal(pack.departments.length, 0);
      assert.equal(pack.orgRoles.length, 0);
      assert.equal(pack.policiesDrive, undefined);
      assert.equal(pack.skills.length, 0);
      assert.equal(pack.approvals.length, 0);
      assert.equal(pack.samples.length, 0);
      continue;
    }

    assert.deepEqual([...pack.defaultComponents], [...starterPackComponents]);
    assert.ok(pack.departments.length >= 3, `${pack.id}: expected at least 3 departments`);
    assert.ok(pack.orgRoles.length >= 2, `${pack.id}: expected at least 2 functional org roles`);

    const deptKeys = new Set<string>();
    const deptCodes = new Set<string>();
    for (const dept of pack.departments) {
      assert.ok(!deptKeys.has(dept.key), `${pack.id}: duplicate department key ${dept.key}`);
      assert.ok(!deptCodes.has(dept.code), `${pack.id}: duplicate department code ${dept.code}`);
      deptKeys.add(dept.key);
      deptCodes.add(dept.code);
      assertBilingual(dept.name, `${pack.id}.departments.${dept.key}`);
    }
    for (const dept of pack.departments) {
      if (dept.parentKey) {
        assert.ok(deptKeys.has(dept.parentKey), `${pack.id}: parentKey ${dept.parentKey} missing`);
      }
    }

    for (const role of pack.orgRoles) {
      assertBilingual(role.name, `${pack.id}.orgRoles.${role.key}.name`);
      assertBilingual(role.description, `${pack.id}.orgRoles.${role.key}.description`);
      if (role.approvalLimit) {
        assert.ok(role.approvalLimit.amount > 0);
        assert.equal(role.approvalLimit.currency.length, 3);
      }
    }

    assert.ok(pack.policiesDrive, `${pack.id}: policiesDrive must be defined`);
    assert.equal(pack.policiesDrive.memberRole, "viewer");
    assertBilingual(pack.policiesDrive.driveName, `${pack.id}.policiesDrive.driveName`);
    assert.match(pack.description.en, /Policies.*Organization Shared Drive/i, `${pack.id}: en description must describe governed Policies Organization Shared Drive`);
    assert.match(pack.description.en, /controlled publishing/i, `${pack.id}: en description must mention controlled publishing`);
    assert.match(pack.description["zh-CN"], /公司制度.*组织共享盘/, `${pack.id}: zh-CN description must describe governed 公司制度 组织共享盘`);
    assert.match(pack.description["zh-CN"], /受控发布/, `${pack.id}: zh-CN description must mention 受控发布`);
    assert.ok(
      pack.policiesDrive.documents.length >= 2 && pack.policiesDrive.documents.length <= 4,
      `${pack.id}: expected 2-4 mature handbook policy docs`,
    );
    for (const doc of pack.policiesDrive.documents) {
      assertBilingual(doc.title, `${pack.id}.policy.${doc.key}.title`);
      assertBilingual(doc.summary, `${pack.id}.policy.${doc.key}.summary`);
      assertBilingual(doc.body, `${pack.id}.policy.${doc.key}.body`);
      assert.ok(doc.body.en.length >= 160, `${pack.id}.policy.${doc.key}.body.en should be handbook-grade`);
      assert.ok(doc.body["zh-CN"].length >= 80, `${pack.id}.policy.${doc.key}.body.zh-CN should be handbook-grade`);
    }

    assert.ok(
      pack.skills.length >= 2 && pack.skills.length <= 3,
      `${pack.id}: expected 2-3 pack-specific skills`,
    );
    for (const skill of pack.skills) {
      assertBilingual(skill.name, `${pack.id}.skill.${skill.key}.name`);
      assertBilingual(skill.description, `${pack.id}.skill.${skill.key}.description`);
      assertBilingual(skill.instructions, `${pack.id}.skill.${skill.key}.instructions`);
      assert.equal(
        skillProblem({ name: skill.name.en, description: skill.description.en, instructions: skill.instructions.en }),
        undefined,
        `${pack.id}.skill.${skill.key} (en) failed skillProblem`,
      );
      assert.equal(
        skillProblem({ name: skill.name["zh-CN"], description: skill.description["zh-CN"], instructions: skill.instructions["zh-CN"] }),
        undefined,
        `${pack.id}.skill.${skill.key} (zh-CN) failed skillProblem`,
      );
    }

    assert.ok(pack.approvals.length >= 1, `${pack.id}: expected at least 1 starter approval slug`);
    for (const slug of pack.approvals) {
      assert.ok(BUILTIN_APPROVAL_SLUGS.has(slug), `${pack.id}: unknown approval slug ${slug}`);
    }

    const customSlugs = new Set<string>();
    for (const custom of pack.customApprovals ?? []) {
      assert.match(custom.slug, APPROVAL_SLUG_RE, `${pack.id}: invalid custom approval slug ${custom.slug}`);
      assert.ok(!BUILTIN_APPROVAL_SLUGS.has(custom.slug), `${pack.id}: custom approval slug collides with built-in ${custom.slug}`);
      assert.ok(!customSlugs.has(custom.slug), `${pack.id}: duplicate custom approval slug ${custom.slug}`);
      customSlugs.add(custom.slug);
      assertBilingual(custom.name, `${pack.id}.customApproval.${custom.slug}.name`);
      assertBilingual(custom.description, `${pack.id}.customApproval.${custom.slug}.description`);
      assert.ok(custom.formSchema.fields.length >= 1, `${pack.id}.customApproval.${custom.slug}: needs fields`);
      assert.deepEqual(
        validateApprovalFormStructure(custom.formSchema),
        [],
        `${pack.id}.customApproval.${custom.slug}: invalid form structure`,
      );
      assert.ok(custom.chainSpec.nodes.length >= 1, `${pack.id}.customApproval.${custom.slug}: needs approval nodes`);
    }

    assert.ok(pack.samples.length >= 1, `${pack.id}: expected at least 1 starter sample`);
    for (const sample of pack.samples) {
      assertBilingual(sample.title, `${pack.id}.sample.${sample.key}.title`);
      assertBilingual(sample.summary, `${pack.id}.sample.${sample.key}.summary`);
      assertBilingual(sample.body, `${pack.id}.sample.${sample.key}.body`);
    }

    if ((NEW_INDUSTRY_6_IDS as readonly string[]).includes(pack.id)) {
      assert.ok(pack.departments.length >= 4, `${pack.id}: industry pack expects >= 4 departments`);
      assert.ok((pack.customApprovals?.length ?? 0) >= 1, `${pack.id}: industry pack expects >= 1 custom approval`);
      assert.ok(pack.samples.some((s) => s.kind === "sheet"), `${pack.id}: industry pack expects a structured sheet sample`);
      assert.ok(pack.samples.some((s) => s.kind === "doc"), `${pack.id}: industry pack expects a template doc sample`);
    }
  }
});

test("simulated-company starter pack links cleanly to SIMULATED_COMPANY", () => {
  const pack = starterPackById("simulated-company");
  assert.ok(pack);
  assert.equal(pack.simulatedCompanyId, SIMULATED_COMPANY.id);
  assert.deepEqual(
    pack.departments.map((d) => d.key),
    SIMULATED_COMPANY.departments.map((d) => d.id),
  );
  assert.deepEqual(
    pack.orgRoles.map((r) => r.key),
    SIMULATED_COMPANY.orgRoles.map((r) => r.id),
  );
  assert.deepEqual(
    pack.approvals,
    SIMULATED_COMPANY.approvals.map((a) => a.slug),
  );
});

test("previewStarterPack respects selected components and locale", () => {
  const finance = starterPackById("finance")!;
  const fullEn = previewStarterPack(finance, finance.defaultComponents, "en-US");
  assert.equal(fullEn.packId, "finance");
  assert.equal(fullEn.counts.departments, finance.departments.length);
  assert.equal(fullEn.counts.orgRoles, finance.orgRoles.length);
  assert.equal(fullEn.counts.policiesDrive, 1);
  assert.equal(fullEn.counts.policyDocs, 3);
  assert.equal(fullEn.items.policiesDriveName, "Policies");

  const subsetZh = previewStarterPack(finance, ["policiesDrive", "skills"], "zh-CN");
  assert.deepEqual(subsetZh.components, ["policiesDrive", "skills"]);
  assert.equal(subsetZh.counts.departments, 0);
  assert.equal(subsetZh.counts.orgRoles, 0);
  assert.equal(subsetZh.counts.policiesDrive, 1);
  assert.equal(subsetZh.items.policiesDriveName, "制度与规范");
  assert.equal(subsetZh.counts.skills, finance.skills.length);
  assert.equal(subsetZh.counts.approvals, 0);
  assert.equal(subsetZh.counts.samples, 0);
  assert.equal(localizeStarterPackText(finance.name, "zh-CN"), "财务、费用与内控合规");
  assert.equal(localizeStarterPackText(finance.name, "en-US"), "Finance, Expense & Compliance");

  const consulting = starterPackById("consulting-agency")!;
  const consultingZh = previewStarterPack(consulting, consulting.defaultComponents, "zh-CN");
  assert.equal(consultingZh.counts.departments, 4);
  assert.equal(consultingZh.counts.orgRoles, 3);
  assert.equal(consultingZh.counts.policyDocs, 3);
  assert.equal(consultingZh.counts.skills, 2);
  assert.equal(consultingZh.counts.approvals, consulting.approvals.length + (consulting.customApprovals?.length ?? 0));
  assert.equal(consultingZh.counts.samples, 2);
  assert.ok(consultingZh.items.approvals.includes("项目立项与折扣审批"));
});

test("starter pack capabilities and events satisfy platform naming and grant rules", () => {
  for (const [key, def] of Object.entries(starterPackCapabilities)) {
    assert.match(def.id, CAPABILITY_ID, `${key} has invalid capability id ${def.id}`);
    assert.ok(def.description.length >= 80, `${def.id} description shorter than 80 chars`);
    assert.deepEqual(grantVocabularyProblems(def.acts), [], `${def.id} grant vocabulary`);
    assert.deepEqual(actConditionProblems(def.acts, def.input), [], `${def.id} act conditions`);
    assert.deepEqual(actTargetProblems(def.acts, def.input), [], `${def.id} act targets`);
  }
  for (const [key, ev] of Object.entries(starterPackEvents)) {
    assert.match(ev.type, EVENT_TYPE, `${key} has invalid event type ${ev.type}`);
    assert.ok(ev.description.length >= 30, `${ev.type} description shorter than 30 chars`);
  }
});
