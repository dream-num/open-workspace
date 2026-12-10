import assert from "node:assert/strict";
import { test } from "node:test";
import { arrowHead, captureFileName, commit, keptRect, mosaicBlock, pixelate, rectOf, redo, startHistory, tooSmall, undo, type Shape } from "./model.ts";

const line: Shape = { kind: "pen", points: [{ x: 1, y: 1 }, { x: 5, y: 5 }], color: "#000", width: 2 };

test("a step can be undone and done again, and a new step forgets what was undone", () => {
  let history = commit(startHistory(), { shapes: [line] });
  history = commit(history, { shapes: [line, line] });
  history = undo(history);
  assert.equal(history.present.shapes.length, 1);
  history = redo(history);
  assert.equal(history.present.shapes.length, 2);
  history = commit(undo(history), { shapes: [line], crop: { x: 0, y: 0, width: 10, height: 10 } });
  assert.equal(redo(history), history);
  assert.equal(undo(undo(undo(history))).present.shapes.length, 0);
});

test("a rectangle is the same whichever way it was dragged, and stays inside the picture", () => {
  const bounds = { width: 100, height: 50 };
  assert.deepEqual(rectOf({ x: 80.4, y: 40 }, { x: 20, y: 10.6 }, bounds), { x: 20, y: 11, width: 60, height: 29 });
  assert.deepEqual(rectOf({ x: -30, y: -5 }, { x: 400, y: 20 }, bounds), { x: 0, y: 0, width: 100, height: 20 });
  assert.equal(tooSmall(rectOf({ x: 5, y: 5 }, { x: 6, y: 30 }, bounds)), true);
});

test("an arrow's head sits at its end and opens toward its start", () => {
  const [tip, left, right] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 5);
  assert.deepEqual(tip, { x: 100, y: 0 });
  assert.ok(left.x < 100 && right.x < 100);
  assert.ok(Math.abs(left.y + right.y) < 1e-9 && left.y !== 0);
});

test("a mosaic leaves one colour for each block and nothing of what it covered", () => {
  // A 4×2 picture: the left block is black and white pixels, the right one all red.
  const data = new Uint8ClampedArray([
    0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255, 255, 0, 0, 255,
    255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
  ]);
  pixelate(data, 4, 2, 2);
  for (const pixel of [0, 1, 4, 5]) assert.deepEqual([...data.slice(pixel * 4, pixel * 4 + 4)], [128, 128, 128, 255]);
  for (const pixel of [2, 3, 6, 7]) assert.deepEqual([...data.slice(pixel * 4, pixel * 4 + 4)], [255, 0, 0, 255]);
});

test("a mosaic's blocks grow with the picture and never get fine enough to read through", () => {
  assert.equal(mosaicBlock({ width: 800, height: 600 }), 12);
  assert.equal(mosaicBlock({ width: 3840, height: 2160 }), 40);
});

test("without a crop, or with one too small to be meant, the whole picture is kept", () => {
  const picture = { width: 300, height: 200 };
  assert.deepEqual(keptRect({ shapes: [] }, picture), { x: 0, y: 0, width: 300, height: 200 });
  assert.deepEqual(keptRect({ shapes: [], crop: { x: 3, y: 3, width: 2, height: 90 } }, picture), { x: 0, y: 0, width: 300, height: 200 });
  assert.deepEqual(keptRect({ shapes: [], crop: { x: 10, y: 20, width: 100, height: 90 } }, picture), { x: 10, y: 20, width: 100, height: 90 });
});

test("a capture's file is named by its time, without characters a file system refuses", () => {
  assert.equal(captureFileName("Screenshot", new Date(2026, 11, 10, 14, 5, 7), "png"), "Screenshot 2026-12-10 14.05.07.png");
});
