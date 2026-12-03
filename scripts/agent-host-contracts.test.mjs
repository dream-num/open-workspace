// The capabilities and events of the agent in a call and of the space agent are declared in the core before any module
// registers them (requirements-agent-host, AGH-045 and AGH-046; docs/design/agent-host.md, section 11), so `pnpm check`, which reads the running server's registry,
// does not see them yet. This holds them to the same rules until the packages that register them do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callAgentCapabilities, callAgentEvents, HOSTING_LISTS } from "../platform/core/src/call-agent.ts";
import { spaceAgentCapabilities, spaceAgentEvents } from "../platform/core/src/space-agent.ts";
import { capabilityProblems, eventProblems } from "./capabilities.mjs";

const capabilities = [...Object.values(callAgentCapabilities), ...Object.values(spaceAgentCapabilities)];
const events = [...callAgentEvents, ...spaceAgentEvents];

test("the declared capabilities are described for programs as the catalog's are (AGF-001, AGF-011)", () => {
  assert.deepEqual(capabilities.flatMap((definition) => capabilityProblems(definition)), []);
  assert.equal(new Set(capabilities.map((definition) => definition.id)).size, capabilities.length);
});

test("the declared events are described for programs as the catalog's are (AGF-002)", () => {
  assert.deepEqual(events.flatMap(eventProblems), []);
  assert.equal(new Set(events.map((definition) => definition.type)).size, events.length);
});

test("an act a hosting agent does without asking that this design declares is a command people are told reaches them", () => {
  const declared = new Map(capabilities.map((definition) => [definition.id, definition]));
  for (const id of HOSTING_LISTS.free) {
    const definition = declared.get(id);
    if (!definition) continue; // An act of an existing module, checked where it is registered.
    assert.equal(definition.kind, "command", id);
    assert.ok(definition.acts.some((act) => act.reaches?.includes("people")), id);
  }
});
