import assert from "node:assert/strict";
import { test } from "node:test";
import { checkedArea, cropped, sameShape, scaled, shapeOf, SHAPES, windowOf } from "./asks.ts";
import { placed } from "./draw.ts";
import { fits, identity, largest, turnedSize, type ImageTransform } from "./image.ts";

/* What a model is sent of an image file and where its answer goes (asks.ts). */

const near = (one: number, other: number) => assert.ok(Math.abs(one - other) < 1e-6, `${one} is not ${other}`);

test("a picture is asked for in the nearest shape, and lies whole and centred on its canvas", () => {
  assert.deepEqual([shapeOf({ width: 900, height: 1000 }), shapeOf({ width: 4000, height: 3000 }), shapeOf({ width: 600, height: 4000 })], ["square", "landscape", "portrait"]);
  assert.deepEqual(placed({ width: 2000, height: 1000 }, SHAPES.landscape), { x: 0, y: 128, width: 1536, height: 768 });
  assert.deepEqual(placed({ width: 100, height: 100 }, SHAPES.square), { x: 0, y: 0, width: 1024, height: 1024 });
});

test("a part lies within the result and is wide enough to be drawn on", () => {
  const result = { width: 400, height: 300 };
  assert.deepEqual(checkedArea(result, { x: -0.5, y: 10, width: 100, height: 290.5 }), { area: { x: 0, y: 10, width: 99.5, height: 290 } });
  for (const wrong of [undefined, {}, { x: 0, y: 0, width: Number.NaN, height: 20 }, { x: 350, y: 0, width: 100, height: 100 }, { x: 0, y: 0, width: 4, height: 100 }, { x: 10, y: 10, width: -40, height: 40 }]) {
    assert.ok("reason" in checkedArea(result, wrong), JSON.stringify(wrong));
  }
  // A result smaller than the least part can still be named whole.
  assert.ok("area" in checkedArea({ width: 10, height: 10 }, { x: 0, y: 0, width: 10, height: 10 }));
});

test("a part is sent with room around it, inside the result, in a shape's proportion where there is room for it", () => {
  const result = { width: 4000, height: 3000 };
  const middle = windowOf(result, { x: 1900, y: 1400, width: 200, height: 200 });
  assert.deepEqual(middle, { x: 1800, y: 1300, width: 400, height: 400 });
  const corner = windowOf(result, { x: 0, y: 2900, width: 300, height: 100 });
  near(corner.x, 0);
  near(corner.y + corner.height, 3000);
  for (const area of [{ x: 10, y: 20, width: 3900, height: 60 }, { x: 5, y: 5, width: 30, height: 2990 }, { x: 0, y: 0, ...result }, { x: 3984, y: 0, width: 16, height: 16 }]) {
    const sent = windowOf(result, area);
    assert.ok(sent.x >= 0 && sent.y >= 0 && sent.x + sent.width <= result.width + 1e-6 && sent.y + sent.height <= result.height + 1e-6, JSON.stringify(sent));
    assert.ok(sent.x <= area.x + 1e-6 && sent.y <= area.y + 1e-6 && sent.x + sent.width >= area.x + area.width - 1e-6 && sent.y + sent.height >= area.y + area.height - 1e-6, JSON.stringify(sent));
  }
});

test("the part of a turned result is a smaller frame on the same picture", () => {
  const source = { width: 1200, height: 800 };
  const whole = cropped(identity(source), { x: 100, y: 50, width: 200, height: 100 });
  assert.deepEqual(whole, { turns: 0, angle: 0, frame: { cx: 200, cy: 100, width: 200, height: 100 } });
  const size = turnedSize(source, 1);
  const tilted: ImageTransform = { turns: 1, angle: 20, frame: largest(size, 20, 1) };
  const { width, height } = tilted.frame;
  const part = cropped(tilted, { x: 0, y: 0, width: width / 2, height: height / 2 });
  assert.ok(fits(size, part.frame, 20));
  // Its far corner is the result's centre.
  const back = cropped(part, { x: width / 2 - 1, y: height / 2 - 1, width: 2, height: 2 });
  near(back.frame.cx, tilted.frame.cx);
  near(back.frame.cy, tilted.frame.cy);
});

test("an answer is held to the shape that was sent, and a result to the largest size a model has a part in", () => {
  assert.equal(sameShape(SHAPES.landscape, { width: 768, height: 512 }), true);
  assert.equal(sameShape(SHAPES.landscape, { width: 1792, height: 1024 }), false);
  assert.deepEqual(scaled({ x: 10, y: 20, width: 30, height: 40 }, { width: 100, height: 100 }, { width: 200, height: 50 }), { x: 20, y: 10, width: 60, height: 20 });
  const area = { x: 0, y: 0, width: 32, height: 32 };
  assert.deepEqual(checkedArea({ width: 4096, height: 200 }, area), { area });
  assert.ok("reason" in checkedArea({ width: 200, height: 4097 }, area));
});
