import assert from "node:assert/strict";
import { test } from "node:test";
import { CommandType } from "@univerjs/core";
import type { PresentationViewOperation } from "@open-workspace/core/call-presentation";
import { createOperationThrottle, normalizeCapturedOperation, parseLiveShareOperations, shouldDetachFollower } from "./presentation.ts";

test("createOperationThrottle emits leading immediately and collapses rapid updates into one trailing emit per id", () => {
  let now = 1000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const emitted: PresentationViewOperation[] = [];
  const throttle = createOperationThrottle(200, (op) => emitted.push(op), {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) { timers.delete(id as unknown as number); },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) { timers.delete(id); t.fn(); }
    }
  };

  // Leading emit fires immediately.
  throttle.push({ id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "s1" } });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].params.subUnitId, "s1");

  // Rapid repeats within 200 ms collapse to the latest value.
  advance(50);
  throttle.push({ id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "s2" } });
  advance(50);
  throttle.push({ id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "s3" } });
  // Different operation id emits independently on its own leading edge.
  throttle.push({ id: "slide.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: 1.5 } });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].id, "slide.operation.set-zoom-ratio");

  // Trailing emit fires at t=1200 with s3 (not s2).
  advance(100);
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].params.subUnitId, "s3");
  throttle.dispose();
});

test("normalizeCapturedOperation and parseLiveShareOperations enforce strict whitelist and reject mutations", () => {
  const ok = normalizeCapturedOperation("sheet", "u1", "sheet.operation.set-scroll", {
    unitId: "u1", sheetId: "sh1", sheetViewStartRow: 5, sheetViewStartColumn: 2, extraInternalFlag: true,
  });
  assert.deepEqual(ok, {
    id: "sheet.operation.set-scroll",
    params: { unitId: "u1", sheetId: "sh1", offsetX: 0, offsetY: 0, sheetViewStartRow: 5, sheetViewStartColumn: 2 },
  });

  // Mutations and mismatched unitId are rejected.
  assert.equal(normalizeCapturedOperation("slide", "u1", "slide.mutation.add-slide-page", { unitId: "u1" }), undefined);
  assert.equal(normalizeCapturedOperation("slide", "u1", "slide.operation.set-active-slide", { unitId: "u2", subUnitId: "s1" }), undefined);

  // parseLiveShareOperations filters out invalid/mutation entries and orders active slide before zoom.
  const parsed = parseLiveShareOperations("slide", "u1", {
    unitID: "u1",
    presenter: "p1",
    operations: {
      "slide.operation.set-zoom-ratio": { id: "slide.operation.set-zoom-ratio", params: JSON.stringify({ unitId: "u1", zoomRatio: 1.25 }) },
      "slide.mutation.delete": { id: "slide.mutation.delete", params: JSON.stringify({ unitId: "u1" }) },
      "slide.operation.set-active-slide": { id: "slide.operation.set-active-slide", params: JSON.stringify({ unitId: "u1", subUnitId: "s4" }) },
    },
  });
  assert.deepEqual(parsed.map((o) => o.id), ["slide.operation.set-active-slide", "slide.operation.set-zoom-ratio"]);
});

test("shouldDetachFollower detaches on local edit, comment, selection, scroll or slide change and NEVER on pointer movement or remote ops (AGH-136)", () => {
  // Pointer movement alone NEVER detaches.
  assert.equal(shouldDetachFollower("slide", "u1", {
    id: "slides-ui.operation.set-pointer",
    type: CommandType.OPERATION,
    params: { unitId: "u1", subUnitId: "s1", pointer: { x: 10, y: 20 } },
  }), false);

  // Remote collab operations and mutations NEVER detach.
  assert.equal(shouldDetachFollower("slide", "u1", {
    id: "slide.operation.set-active-slide",
    type: CommandType.OPERATION,
    params: { unitId: "u1", subUnitId: "s2" },
  }, { fromCollab: true }), false);
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "sheet.mutation.set-range-values",
    type: CommandType.MUTATION,
    params: { unitId: "u1" },
  }, { fromCollab: true }), false);

  // Local edit, comment, selection, scroll, and slide switch DO detach.
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "sheet.mutation.set-range-values",
    type: CommandType.MUTATION,
    params: { unitId: "u1" },
  }), true);
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "thread-comment.command.add-comment",
    type: CommandType.COMMAND,
    params: { unitId: "u1" },
  }), true);
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "sheet.operation.set-selections",
    type: CommandType.OPERATION,
    params: { unitId: "u1" },
  }), true);
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "sheet.operation.set-scroll",
    type: CommandType.OPERATION,
    params: { unitId: "u1", sheetId: "sh1", sheetViewStartRow: 10, sheetViewStartColumn: 0 },
  }), true);
  assert.equal(shouldDetachFollower("slide", "u1", {
    id: "slide.operation.set-active-slide",
    type: CommandType.OPERATION,
    params: { unitId: "u1", subUnitId: "s2" },
  }), true);

  // Edits or selections on a different unitId do NOT detach.
  assert.equal(shouldDetachFollower("sheet", "u1", {
    id: "sheet.operation.set-selections",
    type: CommandType.OPERATION,
    params: { unitId: "other-unit" },
  }), false);
});
