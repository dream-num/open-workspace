import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferScreen, galleryPlayback, watchGallery } from "./gallery.ts";

function tile(id: string, paused = false) {
  const track = { id, enabled: !paused } as MediaStreamTrack;
  return {
    track, closed: false, paused, pauses: 0, resumes: 0,
    pause() { this.pauses++; this.paused = true; track.enabled = false; },
    resume() { this.resumes++; this.paused = false; track.enabled = true; },
  };
}

function grid() {
  let changes = 0;
  const control = galleryPlayback(() => changes++);
  const cameras = Array.from({ length: 9 }, (_, index) => tile("cam-" + index));
  const remove = cameras.map(camera => control.add(camera, "camera")!);
  return { control, cameras, remove, changes: () => changes };
}

function reports() {
  let time = 0, frames = 0, lost = 0, freezeCount = 0, seconds = 0;
  return (fps = 30, height = 720, loss = 0, freezes = 0, decodeMs = 8, id = "cam-0") => {
    time++;
    frames += fps;
    lost += loss;
    seconds += fps * decodeMs / 1000;
    freezeCount += freezes;
    const row = { type: "inbound-rtp", kind: "video", trackIdentifier: id, id, timestamp: 1000 * time,
      framesDecoded: frames, packetsReceived: 100 * time, packetsLost: lost, totalDecodeTime: seconds, freezeCount, frameHeight: height };
    return { values: () => [row] } as unknown as RTCStatsReport;
  };
}

test("only secondary cameras yield after sustained loss and clear intervals restore them in batches", () => {
  const { control, cameras, changes } = grid();
  const mic = tile("voice"), screen = tile("share"), sharedAudio = tile("sound");
  control.add(mic, "microphone");
  control.add(screen, "screen");
  control.add(sharedAudio, "screen-audio");
  const next = reports(), bad = () => next(30, 720, 8);
  for (const sample of [next(), bad(), next(), bad()]) control.update(sample);
  assert.equal(control.paused, 0);
  control.update(bad());
  assert.equal(control.paused, 4);
  control.update(bad());
  control.update(bad());
  assert.equal(control.paused, 8);
  assert.ok(cameras.slice(1).every(camera => !camera.track.enabled && camera.pauses === 0));
  for (const protectedTrack of [cameras[0], mic, screen, sharedAudio]) assert.equal(protectedTrack.pauses, 0);
  for (const sample of [next(), bad(), next()]) control.update(sample);
  assert.equal(control.paused, 8);
  control.update(next());
  assert.equal(control.paused, 4);
  control.update(next());
  assert.equal(control.paused, 0);
  assert.equal(changes(), 4);
  assert.ok(cameras.every(camera => camera.track.enabled && camera.pauses === camera.resumes));
});

test("stable economy playback releases thumbnails and a renewed freeze breaks the streak", () => {
  const { control } = grid(), next = reports();
  control.update(next());
  control.update(next());
  for (let i = 0; i < 4; i++) control.update(next(5, 90));
  assert.equal(control.paused, 8);
  const steady = () => control.update(next(15, 360));
  steady();
  steady();
  assert.equal(control.paused, 4);
  control.update(next(15, 360, 0, 1));
  steady();
  assert.equal(control.paused, 4);
  steady();
  assert.equal(control.paused, 0);
  for (let i = 0; i < 10; i++) control.update(next(14, 360));
  assert.equal(control.paused, 0);
});

test("a stable thumbnail stops holding unrelated cameras but a fresh freeze interrupts recovery", () => {
  const { control } = grid(), next = reports();
  control.update(next());
  control.update(next());
  for (let i = 0; i < 8; i++) control.update(next(5, 90));
  assert.equal(control.paused, 8);
  control.update(next(5, 90, 0, 1));
  for (let i = 0; i < 8; i++) control.update(next(5, 90));
  assert.equal(control.paused, 8);
  control.update(next(5, 90));
  assert.equal(control.paused, 4);
  control.update(next(5, 90));
  assert.equal(control.paused, 0);
});

test("a smooth low-resolution primary can lose cadence without ever reaching HD", () => {
  for (const [height, fps] of [[270, 30], [360, 15], [720, 25]]) {
    const { control } = grid(), next = reports();
    const play = (rate: number) => control.update(next(rate, height));
    for (let i = 0; i < 5; i++) play(5);
    assert.equal(control.paused, 0);
    for (let i = 0; i < 5; i++) play(fps);
    assert.equal(control.paused, 0);
    play(5);
    assert.equal(control.paused, 0);
    play(5);
    assert.equal(control.paused, 4);
    play(fps);
    play(fps);
    assert.equal(control.paused, 0);
    control.update();
    for (let i = 0; i < 5; i++) play(5);
    assert.equal(control.paused, 0);
  }
});

test("screen playout respects an existing target and tolerates unsupported receivers", () => {
  const consumer = (receiver: object) => ({ rtpReceiver: receiver as RTCRtpReceiver });
  const receiver = { jitterBufferTarget: null as number | null };
  bufferScreen(consumer(receiver));
  assert.equal(receiver.jitterBufferTarget, 120);
  receiver.jitterBufferTarget = 50;
  bufferScreen(consumer(receiver));
  assert.equal(receiver.jitterBufferTarget, 50);
  bufferScreen(consumer({}));
  bufferScreen(consumer({ set jitterBufferTarget(_value: number) { throw Error("unsupported"); } }));
});

test("an independent consumer pause during a local hold survives the release", () => {
  const { control, cameras } = grid(), next = reports();
  control.update(next());
  control.update(next(0));
  control.update(next(0));
  assert.equal(control.paused, 4);
  cameras[7].pause();
  control.update(next());
  control.update(next());
  assert.equal(control.paused, 0);
  assert.equal(cameras[7].track.enabled, false);
  assert.equal(cameras[8].track.enabled, true);
});

test("a native low frame rate alone is harmless and a controller never resumes another owner's pause", () => {
  const { control, cameras } = grid(), next = reports();
  cameras[8].pause();
  for (let i = 0; i < 5; i++) control.update(next(5, 90));
  assert.equal(control.paused, 0);
  control.update(next());
  control.update(next(5, 90));
  control.update(next(5, 90));
  assert.equal(control.paused, 3);
  for (let i = 0; i < 5; i++) control.update();
  assert.equal(control.paused, 0);
  assert.equal(cameras[8].resumes, 0);
});

test("decoder pressure and freezes preserve the promoted camera and clear history on replacement", () => {
  const { control, cameras, remove } = grid(), next = reports();
  control.update(next());
  for (let i = 0; i < 2; i++) control.update(next(25, 720, 0, 0, 40));
  for (let i = 0; i < 2; i++) control.update(next(20, 720, 0, 1));
  assert.equal(control.paused, 8);
  remove[0]();
  assert.equal(cameras[1].paused, false);
  assert.equal(control.paused, 7);
  for (let i = 1; i < 8; i++) remove[i]();
  assert.equal(control.paused, 0);
  assert.equal(control.size, 1);
  assert.equal(cameras[8].paused, false);
});

test("the gallery owns one poll and closing the transport invalidates a pending observation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let close: () => void, reads = 0;
  const get = reports();
  const transport = {
    closed: false, observer: { once(_event: string, callback: () => void) { close = callback; } },
    async getStats() { reads++; return get(0); },
  };
  const register = watchGallery(transport as unknown as Parameters<typeof watchGallery>[0], undefined, () => 0);
  const tracks = [tile("cam-0"), tile("cam-1")];
  for (const track of tracks) register({ ...track, observer: { once() {} } } as unknown as Parameters<typeof register>[0], "camera");
  t.mock.timers.tick(500);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(900);
  transport.closed = true;
  close!();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.equal(reads, 2);
});
