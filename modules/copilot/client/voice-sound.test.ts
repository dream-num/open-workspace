import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  isVoiceSoundEnabled,
  playVoiceCue,
  resetVoiceAudioState,
  setVoiceSoundEnabled,
  subscribeVoiceSound,
  warmVoiceAudio,
} from "./voice-sound.ts";

function installFakeAudio(initialState: AudioContextState = "running") {
  const frequencies: number[] = [];
  let resumeCalls = 0;
  class FakeAudioContext {
    state: AudioContextState = initialState;
    currentTime = 1.0;
    destination = {};
    resume() {
      resumeCalls++;
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
    createOscillator() {
      let freq = 0;
      return {
        type: "sine",
        detune: { value: 0 },
        frequency: {
          setValueAtTime(value: number) { freq = value; },
          exponentialRampToValueAtTime() {},
        },
        connect() { return {}; },
        start() { frequencies.push(freq); },
        stop() {},
      };
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() { return {}; },
      };
    }
  }
  const host = globalThis as unknown as { AudioContext?: unknown; localStorage?: unknown };
  const prevAudio = host.AudioContext;
  const prevStorage = host.localStorage;
  host.AudioContext = FakeAudioContext;
  const values: Record<string, string> = {};
  host.localStorage = {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => { values[key] = value; },
    removeItem: (key: string) => { delete values[key]; },
  };
  resetVoiceAudioState();
  return {
    frequencies,
    getResumeCalls: () => resumeCalls,
    restore() {
      resetVoiceAudioState();
      host.AudioContext = prevAudio;
      host.localStorage = prevStorage;
    },
  };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe("voice-sound", () => {
  it("schedules distinct Crystal harmonic cues for start, send, and cancel when enabled", () => {
    const fake = installFakeAudio("running");
    cleanup = fake.restore;

    assert.equal(isVoiceSoundEnabled(), true);
    assert.equal(playVoiceCue("start"), true);
    assert.ok(fake.frequencies.includes(587.33), "start includes D5");
    assert.ok(fake.frequencies.includes(880), "start includes A5");

    fake.frequencies.length = 0;
    assert.equal(playVoiceCue("send"), true);
    assert.ok(fake.frequencies.includes(783.99), "send includes G5");
    assert.ok(fake.frequencies.includes(1174.66), "send includes D6");

    fake.frequencies.length = 0;
    assert.equal(playVoiceCue("cancel"), true);
    assert.ok(fake.frequencies.includes(659.25), "cancel includes E5");
    assert.ok(fake.frequencies.includes(493.88), "cancel includes B4");
  });

  it("silences cues when the user disables sounds and notifies subscribers", () => {
    const fake = installFakeAudio("running");
    cleanup = fake.restore;

    let notified = 0;
    const stop = subscribeVoiceSound(() => { notified++; });
    setVoiceSoundEnabled(false);
    assert.equal(isVoiceSoundEnabled(), false);
    assert.equal(notified, 1);
    assert.equal(playVoiceCue("start"), false);
    assert.equal(fake.frequencies.length, 0);

    setVoiceSoundEnabled(true);
    assert.equal(isVoiceSoundEnabled(), true);
    assert.equal(notified, 2);
    assert.equal(playVoiceCue("start"), true);
    assert.ok(fake.frequencies.length > 0);
    stop();
  });

  it("resumes a suspended AudioContext when warmed or played", async () => {
    const fake = installFakeAudio("suspended");
    cleanup = fake.restore;

    warmVoiceAudio();
    assert.equal(fake.getResumeCalls(), 1);
    assert.equal(playVoiceCue("start"), true);
    await Promise.resolve();
    assert.ok(fake.frequencies.length > 0);
  });
});
