import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureKindOf, captureProblemOf, captureSource, displayMediaOptions, installCaptureSource, canCapture } from "./index.ts";

afterEach(() => installCaptureSource(undefined));

test("a call's sharing asks the browser for what it always asked", () => {
  assert.deepEqual(displayMediaOptions({ purpose: "share", sound: true }), { video: true, audio: true });
});

test("a still stays on what was picked and may take this tab", () => {
  assert.deepEqual(displayMediaOptions({ purpose: "still", excludeSelf: false }),
    { video: true, audio: false, selfBrowserSurface: "include", surfaceSwitching: "exclude" });
});

test("a recording with sound asks for the system's where a browser offers it, and opens on what is preferred", () => {
  assert.deepEqual(displayMediaOptions({ purpose: "record", sound: true, prefer: "window", excludeSelf: true }),
    { video: { displaySurface: "window", width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } }, audio: true, selfBrowserSurface: "exclude", systemAudio: "include" });
});

test("a closed picker is not a failure", () => {
  assert.equal(captureProblemOf({ name: "NotAllowedError" }), "dismissed");
  assert.equal(captureProblemOf({ name: "NotReadableError" }), "busy");
  assert.equal(captureProblemOf(new Error("x")), "failed");
});

test("what was picked is named as a tab, a window or a screen", () => {
  assert.equal(captureKindOf("browser"), "tab");
  assert.equal(captureKindOf("monitor"), "screen");
  assert.equal(captureKindOf(undefined), undefined);
});

test("without a browser that captures, nothing can be picked and a pick says so", async () => {
  assert.equal(canCapture(), false);
  assert.deepEqual(await captureSource().pick({ purpose: "still" }), { problem: "unsupported" });
  assert.equal(captureSource().capabilities().globalShortcut, false);
});

test("a shell's own source stands in for the browser's with no caller changing", async () => {
  const stream = { getTracks: () => [] } as unknown as MediaStream;
  installCaptureSource({
    capabilities: () => ({ tab: false, window: true, screen: true, region: true, globalShortcut: true, ownPicker: true, sound: "system" }),
    pick: async () => ({ stream, kind: "window", label: "Notes" }),
  });
  assert.equal(canCapture(), true);
  assert.deepEqual(await captureSource().pick({ purpose: "record" }), { stream, kind: "window", label: "Notes" });
});
