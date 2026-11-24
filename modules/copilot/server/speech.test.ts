import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { RunView } from "@open-workspace/copilot-contracts";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration, placesOf } from "@open-workspace/server-core/config/service";
import type { SpeakInput } from "@open-workspace/server-core/models";
import { createReadAloud, READ_ALOUD, readAloudSetting } from "./speech.ts";

/*
 * Answers read aloud, with runs and a speech model of the test's own (speech.ts): what of a run reaches the voice,
 * whose run it may be, and the person's choice. The same through the server's ways in, with the stand-in model and on
 * both databases, is apps/api/src/copilot-speech.test.ts.
 */

const ada: ExecutionContext = { workspace: "default", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };
const grace: ExecutionContext = { ...ada, actor: { id: "grace", name: "Grace", kind: "person" } };

const run = (state: RunView["state"], answer: string): RunView => ({
  id: "run-1", session: "s1", state, prompt: "What do the costs add up to? Do not tell anyone.", answer, profileVersion: "p1", provider: "test", use: "copilot.chat", startedAt: 1,
  steps: [{ call: "c1", capability: "office.sheet.read", effect: "none", title: "SECRET-TOOL-TITLE", target: true, outcome: "done", at: 2 }],
  context: { moduleId: "office", surfaceId: "sheet:f1", providerId: "office.sheet", sight: "content", note: "SECRET-CONTEXT-NOTE", resources: [] },
} as unknown as RunView);

function setUp(view: RunView) {
  const repository = memoryConfig();
  const configuration = createConfiguration({ definitions: [readAloudSetting], deployment: { values: new Map(), unknown: [] }, repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const asked: SpeakInput[] = [];
  const readAloud = createReadAloud({
    configuration,
    runs: { read: async (id, context) => { if (id !== view.id || context.actor.id !== "ada") throw new WorkspaceError("not_found", "There is no such run of yours."); return view; } },
    models: {
      available: async () => ({ state: "ready" }),
      speak: async (input) => { asked.push(input); return { bytes: new Uint8Array([73, 68, 51]), mediaType: "audio/mpeg", characters: input.text.length, complete: true }; },
    },
  });
  return { readAloud, configuration, asked };
}

test("V5-07: only the answer's text reaches the voice, without Markdown's marks, the calls, the prompt or what Copilot saw; another person's run is not found", async () => {
  const { readAloud, asked } = setUp(run("done", "The costs add up to **1300**.\n\n```\n=SUM(B2:B3)\n```\n- Rent is the largest."));
  const spoken = await readAloud.speak("run-1", ada);
  assert.deepEqual(spoken, { run: "run-1", audio: "SUQz", mediaType: "audio/mpeg", size: 3, characters: 46, complete: true });
  assert.deepEqual(asked.map(({ use, text, priority }) => [use, text, priority]), [["copilot.speech", "The costs add up to 1300.\nRent is the largest.", "interactive"]]);
  assert.doesNotMatch(JSON.stringify(asked), /SECRET|Do not tell|SUM/);
  await assert.rejects(readAloud.speak("run-1", grace), (error: WorkspaceError) => error.code === "not_found");
  await assert.rejects(readAloud.speak("run-2", ada), (error: WorkspaceError) => error.code === "not_found");
  assert.equal(asked.length, 1);
});

test("V5-07: a run that is still working, or that wrote no text a voice reads, is refused and no model is called", async () => {
  for (const [view, code] of [[run("running", "The costs"), "conflict"], [run("waiting", "The costs"), "conflict"], [run("done", ""), "invalid_input"], [run("done", "```\nSELECT 1;\n```"), "invalid_input"]] as const) {
    const { readAloud, asked } = setUp(view);
    await assert.rejects(readAloud.speak("run-1", ada), (error: WorkspaceError) => error.code === code);
    assert.equal(asked.length, 0);
  }
  // What a stopped or failed run had written can still be read.
  const { readAloud, asked } = setUp(run("cancelled", "So far: 1000."));
  assert.equal((await readAloud.speak("run-1", ada)).characters, 13);
  assert.equal(asked[0].text, "So far: 1000.");
});

test("V5-08: reading each new answer is off until a person turns it on for themselves, and an organization's lock holds", async () => {
  const { readAloud, configuration } = setUp(run("done", "Hello."));
  assert.deepEqual(await readAloud.choice(ada), { readAloud: false, may: { readAloud: true } });
  assert.deepEqual(await readAloud.choose(true, ada), { readAloud: true, may: { readAloud: true } });
  // One person's choice is theirs alone.
  assert.deepEqual(await readAloud.choice(grace), { readAloud: false, may: { readAloud: true } });
  assert.deepEqual(await readAloud.choose(null, ada), { readAloud: false, may: { readAloud: true } });
  await readAloud.choose(true, ada);
  await configuration.change(READ_ALOUD, "organization", placesOf("default"), { value: false, lock: "Shared offices.", actor: "admin", expectedVersion: 0 });
  assert.deepEqual(await readAloud.choice(ada), { readAloud: false, may: { readAloud: false } });
  await assert.rejects(readAloud.choose(true, ada), (error: WorkspaceError) => error.code === "forbidden");
});
