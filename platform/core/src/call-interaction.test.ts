import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { callLiveMessageSchema } from "./call-agent.ts";
import {
  interactionCapabilities, interactionEvents, INTERACTION_LIMITS, isReactionEmoji, REACTION_EMOJIS,
} from "./call-interaction.ts";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv({ allErrors: false });

test("MA7 interaction capability schemas are valid, flat (no top-level oneOf/anyOf/allOf) and cover all channels", () => {
  for (const [key, def] of Object.entries(interactionCapabilities)) {
    assert.match(def.id, CAPABILITY_ID, `${key} has valid capability id`);
    assert.equal(def.module, "meet");
    assert.deepEqual(def.channels, ["http", "mcp", "cli", "automation"]);
    const input = def.input as Record<string, unknown>;
    for (const kw of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(kw in input, false, `${def.id} must not expose top-level ${kw}`);
    }
    ajv.compile(def.input);
    ajv.compile(def.output);
  }
});

test("MA7 declared events exclude individual reactions (AGH-046)", () => {
  const types = interactionEvents.map((e) => e.type);
  for (const type of types) assert.match(type, EVENT_TYPE, type);
  assert.equal(types.some((t) => t.startsWith("meet.reaction.")), false, "reactions stay off the business bus");
  for (const required of ["meet.poll.opened", "meet.poll.closed", "meet.question.submitted", "meet.question.answered", "meet.breakout.opened", "meet.breakout.closed"]) {
    assert.ok(types.includes(required), `missing event ${required}`);
  }
});

test("reaction emojis and live message schema accept valid reactions and reject unknown ones", () => {
  assert.equal(REACTION_EMOJIS.length, 9);
  assert.equal(isReactionEmoji("👍"), true);
  assert.equal(isReactionEmoji("😈"), false);
  assert.equal(INTERACTION_LIMITS.maxBreakoutRooms, 100);
  assert.equal(INTERACTION_LIMITS.defaultCountdownSeconds, 30);

  const validateLive = ajv.compile(callLiveMessageSchema);
  assert.equal(validateLive({ type: "reaction", reaction: { id: "r1", emoji: "🎉", at: 1234, senderName: "Ada" } }), true);
  assert.equal(validateLive({ type: "reactions.state", enabled: false }), true);
  assert.equal(validateLive({ type: "reaction", reaction: { id: "r2", emoji: "😈", at: 1234 } }), false);
});
