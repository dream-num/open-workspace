import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const continuationSizes = [76, 96, 120, 150, 180, 220, 270, 330, 400, 500];

/** Confirm the observed browsers, people and selected network path before a larger private stage. */
export function checkBoundedStage(dir: string, people: number, versions: string[]) {
  assert.ok([8, 32, 64, ...continuationSizes].includes(people));
  const file = join(dir, `meet-capacity-service-${people}.json`);
  const room = JSON.parse(readFileSync(file, "utf8"));
  const progress = JSON.parse(readFileSync(file + ".progress.json", "utf8"));
  assert.deepEqual([room.people, room.joined, room.left, room.receivers, room.cameraReceivers, room.receiversWithTones], Array(6).fill(people));
  assert.deepEqual([progress.phase, progress.join, progress.leave, progress.closedBeforeMeasure], ["finished", people, people, 0]);
  assert.deepEqual([room.senders, room.workerCount, room.mediaPorts, room.consumersPerWorker, room.extraJoinStatus], [2, 4, 4, 500, 409]);
  assert.ok(room.consumers >= 3 * (people - 2) + 4 && room.sampleMs >= 5000);
  assert.equal(versions.length, 2);
  assert.deepEqual(room.receiverBrowsers, [
    { version: versions[0], receivers: people - 4 }, { version: versions[1], receivers: 2 },
  ]);
  const ids: number[] = [], linux: number[] = [], frames: number[] = [];
  const ports = new Set<number>();
  function udp(path: {protocol: string; openingMatched: boolean; samePair: boolean; matchesMediaAddress: boolean; matchesOffer: boolean; selectedPortIndex: number; offeredPortIndex: number}) {
    assert.equal(path.protocol, "udp");
    assert.ok(path.openingMatched && path.samePair && path.matchesMediaAddress && path.matchesOffer);
    assert.equal(path.selectedPortIndex, path.offeredPortIndex);
    ports.add(path.selectedPortIndex);
  }
  assert.equal(room.publishers.length, 2);
  for (const publisher of room.publishers) udp(publisher.path);
  for (const row of room.receipts) {
    ids.push(row.person);
    // Two publishers precede alternating audience assignments until the Linux browser's two seats are full.
    if (row.person < 2) assert.equal(row.browser, -1);
    else if (row.browser === 1) linux.push(row.person);
    else assert.equal(row.browser, 0);
    udp(row);
    const tiles = [row.camera, row.secondCamera].filter(Boolean);
    assert.equal(tiles.length, row.person < 2 ? 1 : 2);
    for (const tile of tiles) {
      assert.ok(tile.continuous && tile.playing && tile.bytes > 0 && tile.packets > 0 && tile.framesDecoded > 0);
      frames.push(tile.framesDecoded);
    }
  }
  const ascending = (x: number, y: number) => x - y;
  assert.deepEqual(ids.sort(ascending), Array.from({ length: people }, (_, i) => i));
  assert.deepEqual(linux.sort(ascending), [3, 5]);
  assert.deepEqual([...ports].sort(ascending), [0, 1, 2, 3]);
  assert.equal(frames.length, 2 * (people - 1));
  assert.equal(room.cameraTiles, frames.length);
  return { people, audience: { leon_mac: people - 4, "win-univer": linux.length }, linuxPeople: linux,
    cameraTiles: frames.length, minimumDecodedFrames: Math.min(...frames), sampleMs: room.sampleMs, extraJoinStatus: room.extraJoinStatus, left: room.left };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, size, localVersion, remoteVersion] = process.argv.slice(2);
  const receipt = checkBoundedStage(dir, Number(size), [localVersion, remoteVersion]);
  writeFileSync(join(dir, `bounded-${size}.json`), JSON.stringify(receipt) + "\n", { mode: 0o600 });
}
