import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { flowDslVersion, type FlowDocument, type FlowRunView, type FlowView } from "../../modules/automation/contracts/index.ts";

export type Call = <T>(i: number, operation: string, input: object) => Promise<T>;
export const activities = ["office.edit", "meet.session", "calendar.schedule", "flow.execute", "sites.edit", "forms.submit"] as const;
type Activity = typeof activities[number] | "agent.execute";

// The synthetic form has one backing table. The in-process collaboration runtime
// and interactive agent sessions each need a stable host. Only API 0 runs queues.
export function suiteOwner(operation: string, splitForms = false) {
  if (operation.startsWith("copilot.run.") || operation.startsWith("office.")) return 0;
  if (operation.startsWith("forms.form.") || operation === "forms.response.submit") return splitForms ? 1 : 0;
  return undefined;
}

type Join = { join: { call: { id: string } } };
type Agent = { state: string; steps: { capability: string; outcome: string; reason?: string }[] };

export function requireAgentResult(run: Agent) {
  assert.equal(run.state, "done");
  // Keep upstream messages and arguments out of test logs.
  if (run.steps.some(step => step.outcome === "failed" && step.reason?.startsWith("invalid_input: This is not a cursor."))) {
    assert.fail("Agent supplied an invalid pagination cursor.");
  }
  assert.deepEqual(run.steps.map(step => [step.capability, step.outcome]), [["drive.file.search", "done"]]);
}

export function requireFlowResult(run: Pick<FlowRunView, "state" | "steps" | "answer">, marker: string) {
  assert.equal(run.state, "done");
  assert.deepEqual(run.steps.map(step => [step.name, step.state]), [["copy", "done"], ["report", "done"]]);
  assert.deepEqual(run.answer, { marker });
}

// Keep polling within the same outstanding job. Admission alone is not a completed run.
async function completed<T extends { state: string }>(read: () => Promise<T>) {
  const until = performance.now() + 25_000;
  for (let delay = 100; performance.now() < until; delay = Math.min(1000, delay * 2)) {
    await sleep(delay);
    const run = await read();
    if (["done", "failed", "cancelled", "denied"].includes(run.state)) return run;
  }
  assert.fail("Run did not finish in the observation window.");
}

export async function prepareSuite(call: Call, people: string[]) {
  assert(people.length >= 10);
  // Editable objects are separate from the immutable originals tested by the read stream.
  const sheet = await call<{ id: string }>(0, "office.document.create", { name: "Workday report", kind: "sheet" });
  const site = await call<{ id: string; version: number }>(1, "sites.project.create", { name: "Team bulletin" });
  const form = await call<{ id: string }>(2, "forms.form.create", {
    title: "Service ticket", sections: [{ id: "main", title: "Request", order: 0, nextAction: { kind: "submit" } }],
    questions: [{ id: "summary", title: "Summary", sectionId: "main", type: "short_answer", required: true, order: 0 }],
    publishing: { collectIdentity: "do_not_collect", limitOneResponse: false, allowEditAfterSubmit: false, anonymousInternal: false },
  });
  await call(2, "forms.form.publish", { id: form.id, audience: { kind: "organization" } });
  const definition: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "default", name: "workday-report", version: "1.0.0" },
    input: { schema: { format: "json", document: { type: "object", required: ["marker"], properties: { marker: { type: "string" } } } } },
    do: [{ copy: { set: { marker: "${ $workflow.input.marker }" } } }, { report: { set: { marker: "${ $workflow.input.marker }" } } }],
  };
  const flow = await call<FlowView>(3, "automation.flow.create", { definition });
  await call(3, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });

  return async (activity: Activity, i: number) => {
    const marker = randomUUID();
    const guest = (i + 1) % people.length;
    switch (activity) {
      case "office.edit": {
        await call(0, "office.sheet.write", { id: sheet.id, cell: "A2", rows: [[marker, i]] });
        const result = await call<{ values: unknown[][] }>(0, "office.sheet.read", { id: sheet.id, range: "A2:B2" });
        assert.deepEqual(result.values, [[marker, i]]);
        return;
      }
      case "meet.session": {
        const { meeting } = await call<{ meeting: { code: string } }>(i, "meet.meeting.create", {
          title: "Standup " + marker, access: "trusted", invitees: [people[guest]],
        });
        const join = (who: number) => call<Join>(who, "meet.session.join", { code: meeting.code, clientKind: "page" });
        const host = (await join(i)).join.call.id;
        assert(host);
        try {
          assert.equal((await join(guest)).join.call.id, host);
          const result = await call<{ question: { id: string } }>(guest, "meet.question.submit", { call: host, text: "Any blockers?" });
          assert(result.question.id);
        } finally {
          await call(i, "rtc.call.end", { call: host });
        }
        return;
      }
      case "calendar.schedule": {
        const event = await call<{ id: string }>(i, "calendar.event.create", { title: marker, attendees: [people[guest]],
          time: { kind: "zoned", start: "2027-06-01T10:00", end: "2027-06-01T10:15", timeZone: "UTC" } });
        const saved = await call<{ title: string }>(i, "calendar.event.get", { event: event.id });
        assert.equal(saved.title, marker);
        return;
      }
      case "flow.execute": {
        const { run } = await call<{ run: string }>(3, "automation.flow.run", { id: flow.id, mode: "live", input: { marker } });
        requireFlowResult(await completed(() => call<FlowRunView>(3, "automation.run.get", { id: run })), marker);
        return;
      }
      case "sites.edit": {
        const saved = await call<{ version: number }>(1, "sites.draft.update", {
          site: site.id, baseVersion: site.version, put: [{ path: "index.html", content: "<p>" + marker + "</p>" }],
        });
        assert.equal(saved.version, site.version + 1);
        site.version = saved.version;
        return;
      }
      case "forms.submit": {
        const { response } = await call<{ response: { id: string; baseRecordId: string } }>(i === 2 ? guest : i, "forms.response.submit",
          { formId: form.id, answers: { summary: marker } });
        assert(response.id && response.baseRecordId);
        return;
      }
      case "agent.execute": {
        const { id } = await call<{ id: string }>(i, "copilot.run.start", {
          prompt: 'Use drive_file_search exactly once with arguments {"q":"Site","limit":10}. Then answer with the number of matches only.',
        });
        requireAgentResult(await completed(async () => (await call<{ run: Agent }>(i, "copilot.run.read", { id })).run));
      }
    }
  };
}
