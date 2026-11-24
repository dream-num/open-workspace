import assert from "node:assert/strict";
import { test } from "node:test";
import { brandTokens } from "./brand.ts";

test("a brand writes its ramp over the pack's primary palette and names the pack's contexts, and nothing else", () => {
  assert.deepEqual(brandTokens(undefined), { properties: {}, attributes: {} });
  assert.deepEqual(brandTokens({ name: "Northstar Freight", font: "default", shape: null }), { properties: {}, attributes: {} });
  assert.deepEqual(brandTokens({ ramp: { 100: "#D8E5E0", 600: "#0b5c4a" }, font: "serif", shape: "square" }), {
    properties: { "--ow-palette-primary-100": "#d8e5e0", "--ow-palette-primary-600": "#0b5c4a" },
    attributes: { brandColor: "", shape: "square", font: "serif" },
  });
  // What does not have the form of a color, a step or a context's name is never written into the page's styles.
  assert.deepEqual(brandTokens({
    ramp: { 600: "red; background: url(https://elsewhere.example/x)", "600; x": "#0b5c4a", 700: "#12345" },
    font: "serif; } body { display: none", shape: "Square",
  }), { properties: {}, attributes: {} });
});
