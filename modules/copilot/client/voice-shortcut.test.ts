import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoiceHoldController, formatVoiceShortcut, shortcutFromKeyEvent, type KeyEventLike } from "./voice-shortcut.ts";

function key(overrides: Partial<KeyEventLike> & Pick<KeyEventLike, "code" | "key">): KeyEventLike {
  return {
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    ...overrides,
  };
}

test("formatVoiceShortcut shows platform-appropriate labels for modifiers and combos", () => {
  assert.equal(formatVoiceShortcut("AltRight", true), "Right ⌥");
  assert.equal(formatVoiceShortcut("AltRight", false), "Right Alt");
  assert.equal(formatVoiceShortcut("ShiftRight", true), "Right ⇧");
  assert.equal(formatVoiceShortcut("ShiftRight", false), "Right Shift");
  assert.equal(formatVoiceShortcut("Alt+Space", true), "⌥ + Space");
  assert.equal(formatVoiceShortcut("Alt+Space", false), "Alt + Space");
  assert.equal(formatVoiceShortcut("Control+Period", true), "⌃ + .");
  assert.equal(formatVoiceShortcut("Control+Period", false), "Ctrl + .");
  assert.equal(formatVoiceShortcut("off", true), "");
});

test("shortcutFromKeyEvent records single modifiers on keyup and combos on keydown while rejecting bare typing keys", () => {
  assert.equal(shortcutFromKeyEvent(key({ code: "AltRight", key: "Alt", altKey: true }), "keydown", false), undefined);
  assert.equal(shortcutFromKeyEvent(key({ code: "AltRight", key: "Alt" }), "keyup", false), "AltRight");
  assert.equal(shortcutFromKeyEvent(key({ code: "AltRight", key: "Alt" }), "keyup", true), undefined);
  assert.equal(shortcutFromKeyEvent(key({ code: "Space", key: " ", altKey: true }), "keydown", false), "Alt+Space");
  assert.equal(shortcutFromKeyEvent(key({ code: "F8", key: "F8" }), "keydown", false), "F8");
  assert.equal(shortcutFromKeyEvent(key({ code: "KeyA", key: "a" }), "keydown", false), undefined);
  assert.equal(shortcutFromKeyEvent(key({ code: "Space", key: " " }), "keydown", false), undefined);
});

test("hold controller ignores short taps under 220ms and normal modifier combos, and dispatches on release after hold", () => {
  const events: string[] = [];
  let pending: (() => void) | undefined;
  const fire = () => pending?.();
  const controller = createVoiceHoldController({
    getShortcut: () => "AltRight",
    canStart: () => true,
    schedule: (fn) => { pending = fn; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clear: () => { pending = undefined; },
    onStart: () => events.push("start"),
    onLock: () => events.push("lock"),
    onFinish: () => events.push("finish"),
    onCancel: () => events.push("cancel"),
  });

  // 1. Short tap (< 220ms) is silently ignored.
  controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  assert.equal(controller.state(), "arming");
  controller.onKeyUp(key({ code: "AltRight", key: "Alt" }));
  assert.equal(controller.state(), "idle");
  assert.deepEqual(events, []);

  // 2. Pressing another key during arming aborts so normal combos keep working.
  controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  const combo = controller.onKeyDown(key({ code: "ArrowLeft", key: "ArrowLeft", altKey: true }));
  assert.equal(combo.handled, false);
  assert.equal(controller.state(), "idle");
  assert.equal(pending, undefined);

  // 3. Holding past threshold starts listening; releasing finishes directly.
  controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  fire();
  assert.equal(controller.state(), "listening");
  assert.deepEqual(events, ["start"]);
  const up = controller.onKeyUp(key({ code: "AltRight", key: "Alt" }));
  assert.equal(up.preventDefault, true);
  assert.equal(controller.state(), "idle");
  assert.deepEqual(events, ["start", "finish"]);
});

test("hold controller supports Space hands-free lock, Enter finish, Escape cancel, permission blur, and disabled voice gate", () => {
  const events: string[] = [];
  let ready = false;
  let starting = false;
  let pending: (() => void) | undefined;
  const controller = createVoiceHoldController({
    getShortcut: () => "AltRight",
    canStart: () => ready,
    isStarting: () => starting,
    schedule: (fn) => { pending = fn; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clear: () => { pending = undefined; },
    onStart: () => events.push("start"),
    onLock: () => events.push("lock"),
    onFinish: () => events.push("finish"),
    onCancel: () => events.push("cancel"),
  });

  // When no speech model is configured (canStart false), holding does nothing.
  const blocked = controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  assert.equal(blocked.handled, false);
  assert.equal(controller.state(), "idle");

  // Once ready, Space locks hands-free mode so releasing AltRight keeps listening, and Enter finishes.
  ready = true;
  controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  pending?.();
  const lockKey = controller.onKeyDown(key({ code: "Space", key: " ", altKey: true }));
  assert.deepEqual(lockKey, { handled: true, preventDefault: true });
  assert.equal(controller.state(), "locked");
  controller.onKeyUp(key({ code: "AltRight", key: "Alt" }));
  assert.equal(controller.state(), "locked");
  controller.onKeyDown(key({ code: "Enter", key: "Enter" }));
  assert.equal(controller.state(), "idle");
  assert.deepEqual(events, ["start", "lock", "finish"]);

  // Blur during microphone permission prompt transitions smoothly to locked instead of cancelling.
  events.length = 0;
  starting = true;
  controller.onKeyDown(key({ code: "AltRight", key: "Alt", altKey: true }));
  pending?.();
  controller.onBlur();
  assert.equal(controller.state(), "locked");
  controller.onKeyDown(key({ code: "Escape", key: "Escape" }));
  assert.equal(controller.state(), "idle");
  assert.deepEqual(events, ["start", "lock", "cancel"]);
});

test("hold controller supports custom modifier combos like Alt+Space and ignores when set to off", () => {
  const events: string[] = [];
  let shortcut = "Alt+Space";
  let pending: (() => void) | undefined;
  const controller = createVoiceHoldController({
    getShortcut: () => shortcut,
    canStart: () => true,
    schedule: (fn) => { pending = fn; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clear: () => { pending = undefined; },
    onStart: () => events.push("start"),
    onLock: () => events.push("lock"),
    onFinish: () => events.push("finish"),
    onCancel: () => events.push("cancel"),
  });

  const down = controller.onKeyDown(key({ code: "Space", key: " ", altKey: true }));
  assert.deepEqual(down, { handled: true, preventDefault: true });
  pending?.();
  assert.equal(controller.state(), "listening");
  controller.onKeyUp(key({ code: "Space", key: " ", altKey: true }));
  assert.equal(controller.state(), "idle");
  assert.deepEqual(events, ["start", "finish"]);

  // Disabled when set to off.
  shortcut = "off";
  assert.equal(controller.onKeyDown(key({ code: "Space", key: " ", altKey: true })).handled, false);
});

test("a pointer hold cancels on focus loss and a late release cannot send twice", () => {
  const events: string[] = [];
  const controller = createVoiceHoldController({
    getShortcut: () => "off",
    canStart: () => true,
    onStart: () => events.push("start"),
    onLock: () => events.push("lock"),
    onFinish: () => events.push("finish"),
    onCancel: () => events.push("cancel"),
  });
  controller.onPointerHold();
  controller.onBlur();
  controller.onPointerEnd(false);
  controller.onPointerHold();
  controller.onKeyDown(key({ code: "Space", key: " " }));
  controller.onPointerEnd(false);
  controller.onKeyDown(key({ code: "Enter", key: "Enter" }));
  assert.deepEqual(events, ["start", "cancel", "start", "lock", "finish"]);
});
