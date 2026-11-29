import assert from "node:assert/strict";
import { test } from "node:test";
import { audioConstraints } from "./devices.ts";
import { createNoisePreference, noiseAvailable } from "./noise.ts";

function microphone(enabled = true) {
  const device = { accepts: true };
  const constraints = { deviceId: { exact: "microphone" }, echoCancellation: true };
  const applied: MediaTrackConstraints[] = [];
  const track = {
    readyState: "live",
    stop() { track.readyState = "ended"; },
    getSettings: () => ({ deviceId: "usb", noiseSuppression: enabled }),
    getConstraints: () => constraints,
    getCapabilities: () => ({ noiseSuppression: [true, false] }),
    async applyConstraints(next: MediaTrackConstraints) { applied.push(next); if (device.accepts) enabled = (next.noiseSuppression as ConstrainBooleanParameters).exact!; },
  };
  return { device, track, media: track as unknown as MediaStreamTrack, applied, constraints };
}

test("a local preference needs no device and follows the chosen microphone without altering its other constraints", async () => {
  const noise = createNoisePreference();
  assert.equal(audioConstraints().noiseSuppression, true);
  await noise.set(false);
  assert.deepEqual(audioConstraints("usb", noise.state().preferred), { deviceId: { exact: "usb" }, echoCancellation: true, noiseSuppression: false, autoGainControl: true });
  const mic = microphone();
  await noise.set(false, mic.media);
  assert.deepEqual(mic.applied, [{ ...mic.constraints, noiseSuppression: { exact: false } }]);
  assert.equal(noise.state().pending, false);
  assert.equal(noise.state().failed, undefined);
  // Some browsers report a recognized constraint but cannot change it on this device.
  mic.device.accepts = false;
  await noise.set(true, mic.media);
  assert.equal(noise.state().preferred, false);
  assert.equal(noise.state().failed, true);
});

test("fixed microphone processing stays disabled and a device ending during a change cannot overwrite the choice", async () => {
  const noise = createNoisePreference();
  const mic = microphone();
  assert.equal(noiseAvailable(false), false);
  assert.equal(noiseAvailable(true, mic.media), true);
  mic.track.getCapabilities = () => ({ noiseSuppression: [true] });
  assert.equal(noiseAvailable(true, mic.media), false);
  let release!: () => void;
  mic.track.applyConstraints = () => new Promise<void>(resolve => { release = resolve; });
  const first = noise.set(false, mic.media);
  assert.equal(noise.state().pending, true);
  await noise.set(false);
  mic.track.readyState = "ended";
  release();
  await first;
  assert.deepEqual(noise.state(), { preferred: true, pending: false });
});

test("a pinned microphone recovers its old setting if refused and stops a capture arriving after leave", async () => {
  const original = microphone();
  original.device.accepts = false;
  const wrong = microphone(true), restored = microphone(true);
  const opened = [wrong, restored];
  const choices: boolean[] = [];
  const noise = createNoisePreference(async (constraints, id, value) => {
    assert.equal(id, "usb");
    assert.deepEqual(constraints, original.constraints);
    choices.push(value);
    return opened.shift()!.media;
  });
  await noise.set(false, original.media, async (before, open) => {
    assert.equal(before, original.media);
    before.stop();
    return open(() => true);
  });
  assert.deepEqual(choices, [false, true]);
  assert.equal(wrong.track.readyState, "ended");
  assert.equal(restored.track.readyState, "live");
  assert.deepEqual(noise.state(), { preferred: true, pending: false, failed: true });

  const late = microphone(false), second = microphone();
  second.device.accepts = false;
  let current = true;
  const leaving = createNoisePreference(async () => { current = false; return late.media; });
  await leaving.set(false, second.media, async (_, open) => open(() => current));
  assert.equal(late.track.readyState, "ended");
  assert.equal(leaving.state().preferred, true);
});
