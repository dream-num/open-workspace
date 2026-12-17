import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_SOUND_PACK,
  getActiveSoundPack,
  isSoundChannelEnabled,
  playWorkspaceSound,
  resetSoundEngineForTest,
  setSoundChannelEnabled,
  SOUND_PACKS,
  startWorkspaceSoundLoop,
  subscribeSoundChannel,
  warmSoundEngine,
  type WorkspaceSoundId,
} from "./sound.ts";

function installFakeAudio(initialState: AudioContextState = "running") {
  const startedFrequencies: number[] = [];
  let filterCount = 0;
  let delayCount = 0;
  let resumeCount = 0;

  const stubNode = () => ({ connect: () => ({}) });
  class FakeAudioContext {
    state: AudioContextState = initialState;
    currentTime = 2.0;
    destination = {};
    resume() {
      resumeCount++;
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
    createDynamicsCompressor() {
      return { threshold: { value: 0 }, ratio: { value: 1 }, ...stubNode() };
    }
    createDelay() {
      delayCount++;
      return { delayTime: { value: 0 }, ...stubNode() };
    }
    createBiquadFilter() {
      filterCount++;
      return {
        type: "lowpass",
        Q: { value: 1 },
        frequency: { value: 1000, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        ...stubNode(),
      };
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        ...stubNode(),
      };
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
        start() { startedFrequencies.push(freq); },
        stop() {},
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
  resetSoundEngineForTest();
  return {
    startedFrequencies,
    getFilterCount: () => filterCount,
    getDelayCount: () => delayCount,
    getResumeCount: () => resumeCount,
    restore() {
      resetSoundEngineForTest();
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

describe("client-core sound engine", () => {
  it("synthesizes every voice and meeting sound through the Crystal filter + air reverb rig", () => {
    const fake = installFakeAudio("running");
    cleanup = fake.restore;

    const allIds: WorkspaceSoundId[] = [
      "voice-start", "voice-send", "voice-cancel",
      "call-ring", "call-ringback", "call-join", "call-leave",
      "call-peer-join", "call-peer-leave", "call-hand", "call-knock",
      "call-chat", "call-record-start", "call-record-stop",
    ];
    for (const id of allIds) {
      fake.startedFrequencies.length = 0;
      assert.equal(playWorkspaceSound(id), true, `expected ${id} to play`);
      assert.ok(fake.startedFrequencies.length >= 2, `expected multi-harmonic voices for ${id}`);
    }
    assert.ok(fake.getDelayCount() >= 2, "expected dual-tap studio air reverb");
    assert.ok(fake.getFilterCount() > allIds.length, "expected dynamic low-pass filtering");
  });

  it("keeps voice and meet sound channels independently toggleable", () => {
    const fake = installFakeAudio("running");
    cleanup = fake.restore;

    let meetNotified = 0;
    const unsub = subscribeSoundChannel("meet", () => { meetNotified++; });

    setSoundChannelEnabled("meet", false);
    assert.equal(isSoundChannelEnabled("meet"), false);
    assert.equal(isSoundChannelEnabled("voice"), true);
    assert.equal(meetNotified, 1);
    assert.equal(playWorkspaceSound("call-join"), false);
    assert.equal(playWorkspaceSound("voice-start"), true);

    setSoundChannelEnabled("meet", true);
    assert.equal(playWorkspaceSound("call-join"), true);
    unsub();
  });

  it("ships three distinct built-in sound packs with different melodies and reads document dataset.sound", () => {
    const fake = installFakeAudio("running");
    cleanup = fake.restore;

    assert.equal(DEFAULT_SOUND_PACK, "crystal");
    assert.deepEqual([...SOUND_PACKS], ["crystal", "marimba", "rhodes"]);
    assert.equal(getActiveSoundPack(), "crystal");

    const signatures = new Map<string, number[]>();
    for (const pack of SOUND_PACKS) {
      fake.startedFrequencies.length = 0;
      assert.equal(playWorkspaceSound("call-join", pack), true);
      signatures.set(pack, [...fake.startedFrequencies]);
    }
    // Each pack uses a distinct musical key and melody (C major vs F major vs D major).
    assert.notDeepEqual(signatures.get("crystal"), signatures.get("marimba"));
    assert.notDeepEqual(signatures.get("crystal"), signatures.get("rhodes"));
    assert.notDeepEqual(signatures.get("marimba"), signatures.get("rhodes"));

    // Explicit preview override plays even if the user muted the channel locally.
    setSoundChannelEnabled("meet", false);
    assert.equal(playWorkspaceSound("call-join"), false);
    assert.equal(playWorkspaceSound("call-join", "rhodes"), true);
  });

  it("starts and cleanly stops looping ringtones and resumes suspended AudioContext", async () => {
    const fake = installFakeAudio("suspended");
    cleanup = fake.restore;

    warmSoundEngine("meet");
    assert.equal(fake.getResumeCount(), 1);
    const stop = startWorkspaceSoundLoop("call-ring");
    await Promise.resolve();
    assert.ok(fake.startedFrequencies.length > 0);
    stop();
  });
});
