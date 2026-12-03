// The capabilities and events of the agent in a call and of the space agent are declared in the core before any module
// registers them (requirements-agent-host, AGH-045 and AGH-046; docs/design/agent-host.md, section 11), so `pnpm check`, which reads the running server's registry,
// does not see them yet. This holds them to the same rules until the packages that register them do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { offerProblems } from "../platform/core/src/agent-delegation.ts";
import { CALL_ROLE_ACTS, callAgentCapabilities, callAgentEvents } from "../platform/core/src/call-agent.ts";
import { SPACE_ROLE_ACTS, spaceAgentCapabilities, spaceAgentEvents } from "../platform/core/src/space-agent.ts";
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

test("an act a role does without asking that this design declares is a command people are told reaches them", () => {
  const declared = new Map(capabilities.map((definition) => [definition.id, definition]));
  for (const offer of [CALL_ROLE_ACTS.host, CALL_ROLE_ACTS.attendee, SPACE_ROLE_ACTS]) {
    assert.deepEqual(offerProblems(offer), []);
    for (const act of offer) {
      const definition = declared.get(act.capability);
      // An act of an existing module is checked where it is registered.
      if (!definition || act.starts !== "free") continue;
      assert.equal(definition.kind, "command", act.capability);
      assert.ok(definition.acts.some((each) => each.reaches?.includes("people")), act.capability);
    }
  }
});

test("an appointment's own capabilities are on every role's never list where the role's module declares them", () => {
  const never = (offer) => offer.filter((act) => act.most === "never").map((act) => act.capability);
  for (const id of ["meet.agent.appoint", "meet.agent.update", "meet.agent.resume", "meet.listening.set"]) assert.ok(never(CALL_ROLE_ACTS.host).includes(id), id);
  for (const id of ["chat.agent.appoint", "chat.agent.update", "chat.agent.mode.set"]) assert.ok(never(SPACE_ROLE_ACTS).includes(id), id);
});
