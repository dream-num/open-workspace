import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { examples, validateAvatar } from "open-bot-avatar";
import { agentColors, agentPalette, agentShapes, faceStates, firstFace, randomFace, type AgentFace } from "@open-workspace/copilot-contracts";
import { checkDefinition, shapeDefinition } from "@open-workspace/copilot-contracts/shapes";
import { checkedDefinition, stillSvg } from "./face.ts";

/*
 * The agent's face by Open Bot Avatar (decision 0061; WSA-001): the workspace's set of twenty-three shapes, each a
 * definition that passes the package's check; the package's eleven colors; the still twin drawn on the server; and the
 * kept stills of every shape and state, which an upgrade of the package is read against.
 */

test("every shape of the set is a definition that passes validateAvatar: the package's seven and the gallery's sixteen", () => {
  assert.equal(agentShapes.length, 23);
  const ids = new Set<string>();
  for (const shape of agentShapes) {
    const definition = shapeDefinition(shape);
    assert.equal(validateAvatar(definition).ok, true, shape);
    assert.equal(shapeDefinition(shape), definition, "a shape's checked definition is kept once");
    ids.add(definition.id);
  }
  assert.equal(ids.size, 23, "no two shapes share a definition");
  // The package's seven come from the package itself, the chat bubble under the package's own id.
  assert.deepEqual(agentShapes.slice(0, 7).map((shape) => shapeDefinition(shape).id), examples.map((example) => example.id));
});

test("a definition that fails the check is refused, before it is kept or drawn", () => {
  assert.throws(() => checkDefinition({ version: 1, id: "box", name: "Box", body: { path: "M20 20 H80 V80 H20 Z" }, eyes: { x: 50, y: 46, spacing: 15, scale: 1 }, script: "alert(1)" }), /unknown field "script"/);
  assert.throws(() => checkDefinition({ version: 1, id: "dot", name: "Dot", body: { path: "M48 48 H52 V52 H48 Z" }, eyes: { x: 50, y: 50, spacing: 15, scale: 1 } }), /too small/);
  assert.throws(() => checkedDefinition({ shape: "dragon", color: "#000000", eyes: "#ffffff" } as unknown as AgentFace), { code: "invalid_input" });
});

test("the palette is the package's eleven colors, and a first face takes a bright one", () => {
  assert.deepEqual([...agentPalette], ["#f4f4f4", "#a8693f", "#f2384b", "#ff6a1a", "#f8a01c", "#1fbf68", "#14b3a5", "#1f7cf2", "#8b5cf6", "#ec4899", "#7a7a7a"]);
  assert.equal(new Set(agentColors.map((color) => color.name)).size, 11);
  for (let index = 0; index < 200; index++) {
    const face = firstFace(`agent-${index}`);
    assert.ok(agentPalette.includes(face.color) && !["#f4f4f4", "#7a7a7a"].includes(face.color), face.color);
    assert.ok(agentShapes.includes(face.shape));
  }
  const drawn = randomFace(() => 0.99);
  assert.deepEqual(drawn, { shape: "witch-hat", color: "#7a7a7a", eyes: "#202124" });
});

test("the still is one SVG, named by the label, escaped, at the size asked within its bounds", () => {
  const svg = stillSvg({ shape: "mug", color: "#1f7cf2", eyes: "#202124" }, { label: "Mochi · <Ada>'s agent", state: "waiting", size: 2 });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 100 100" width="16" height="16" role="img" aria-label="Mochi · &#60;Ada&#62;&#39;s agent"/);
  assert.match(svg, /<title>Mochi · &#60;Ada&#62;&#39;s agent<\/title>/);
  assert.doesNotMatch(svg, /<script|<foreignObject|\son[a-z]+=/i);
  assert.doesNotMatch(stillSvg({ shape: "mug", color: "#1f7cf2", eyes: "#202124" }, { label: "Mochi" }), /^<svg[^>]* width=/, "without a size it is fluid");
});

test("the kept stills of every shape and state are drawn the same: an upgrade of the package shows here what it changes", () => {
  const kept = JSON.parse(readFileSync(new URL("./face-stills.json", import.meta.url), "utf8")) as Record<string, string>;
  const now: Record<string, string> = {};
  for (const shape of agentShapes) {
    for (const state of faceStates) {
      const svg = stillSvg({ shape, color: "#1f7cf2", eyes: "#202124" }, { label: shape, state, size: 64 });
      now[`${shape} ${state}`] = createHash("sha256").update(svg).digest("hex").slice(0, 16);
    }
  }
  const changed = Object.keys(now).filter((key) => kept[key] !== now[key]);
  assert.deepEqual(changed, [], `These stills changed; look at them, and keep the new table if they are right:\n${JSON.stringify(now, null, 2)}`);
});
