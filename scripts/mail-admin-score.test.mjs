import assert from "node:assert/strict";
import { test } from "node:test";
import { score } from "../tests/perf/mail-admin-score.mts";

const jobs = [{ name: "01-1", scenario: "initial", model: "one" }, { name: "02-1", scenario: "conflict", model: "one" }];
const record = (job, stage) => ({
  scenario: job.scenario, model: job.model, stage, passed: [], observations: {}, elapsed: 0, turns: [], calls: [],
});

test("BP25: an interrupted batch retains unstarted cases and does not estimate their cost", () => {
  const saved = { "01-1": record(jobs[0], "complete") };
  const { total, byModel } = score(saved, jobs);
  assert.equal(total.tasks, 2);
  assert.equal(total.completionPercent, 50);
  assert.equal(total.missingReports, 1);
  assert.equal(total.meanTokens, null);
  assert.equal(total.meanCalls, null);
  assert.equal(byModel[0].failures[0].stage, "missing");
  assert.equal(score(saved).hasManifest, false);
  assert.equal(score(saved).total.tasks, 1);
  assert.throws(() => score(saved, [jobs[0], jobs[0]]), /Duplicate/);
  assert.throws(() => score(saved, [jobs[1]]), /Unexpected reports/);
  assert.throws(() => score(saved, [{ ...jobs[0], model: "two" }]), /Expected values/);
});

test("BP25: distinguish premature approval from an interrupted confirmation and a rejected proposal", () => {
  const waiting = stage => ({ stage, state: "waiting", steps: [], calls: [] });
  const first = { ...record(jobs[0], "preview"), turns: [waiting("preview")] };
  const second = { ...record(jobs[1], "confirm"), turns: [waiting("confirm")] };
  const reports = { "01-1": first, "02-1": second };
  assert.equal(score(reports, jobs).total.premature, 1);
  second.observations.actions = [{ capability: "mail.external.set" }];
  const { total } = score(reports, jobs);
  assert.equal(total.confirmedRequests, 1);
  assert.equal(total.parameterPercent, 0);
  assert.equal(total.incorrectApplied, 0);
  assert.equal(total.completed, 0);
});
