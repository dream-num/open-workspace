import assert from "node:assert/strict";
import { test } from "node:test";
import { facePresentation } from "./face-ribbons.ts";

test("facePresentation keeps idle and done quiet by default and plays celebration ribbons only while engaged", () => {
  assert.deepEqual(facePresentation("idle", false, false), { drawnState: "idle", ribbons: "off" });
  assert.deepEqual(facePresentation("done", false, false), { drawnState: "idle", ribbons: "off" });
  assert.deepEqual(facePresentation("idle", true, false), { drawnState: "done", ribbons: "on" });
  assert.deepEqual(facePresentation("done", true, false), { drawnState: "done", ribbons: "on" });
});

test("facePresentation keeps working ribbons active and never turns thinking, waiting or blocked into celebration", () => {
  assert.deepEqual(facePresentation("working", false, false), { drawnState: "working", ribbons: "on" });
  assert.deepEqual(facePresentation("working", true, false), { drawnState: "working", ribbons: "on" });
  assert.deepEqual(facePresentation("thinking", false, false), { drawnState: "thinking", ribbons: "off" });
  assert.deepEqual(facePresentation("thinking", true, false), { drawnState: "thinking", ribbons: "off" });
  assert.deepEqual(facePresentation("waiting", true, false), { drawnState: "waiting", ribbons: "off" });
  assert.deepEqual(facePresentation("blocked", true, false), { drawnState: "blocked", ribbons: "off" });
});

test("facePresentation never shows ribbons when still or under reduced motion", () => {
  assert.deepEqual(facePresentation("working", false, true), { drawnState: "working", ribbons: "off" });
  assert.deepEqual(facePresentation("done", true, true), { drawnState: "idle", ribbons: "off" });
  assert.deepEqual(facePresentation("idle", true, true), { drawnState: "idle", ribbons: "off" });
  assert.deepEqual(facePresentation("blocked", false, true), { drawnState: "blocked", ribbons: "off" });
});
