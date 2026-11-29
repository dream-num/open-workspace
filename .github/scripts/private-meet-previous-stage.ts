import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkBoundedStage, continuationSizes } from "./private-meet-bounded-stage.ts";

const workload = "d16bdc823974d08d868a6423c812d49bef0c6f03";
const firstDirector = "2403d2fa607bb1a5db33ced3fc1c1bbeb4bcdb35";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const read = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(read(file));
const options = { maxBuffer: 32 * 1024 * 1024 };
function api(path: string) {
  return execFileSync("curl", ["-fsSL", "--max-time", "35", "--retry", "2", "--proto", "=https", "--proto-redir", "=https", "-K", "-",
    "https://api.github.com/repos/dream-num/open-workspace/actions/" + path],
  { ...options, input: 'header = "Authorization: Bearer ' + process.env.GH_TOKEN + '"\n' });
}
const get = (path: string) => JSON.parse(api(path).toString());
const unzip = (file: string, member: string) => execFileSync("unzip", ["-p", file, member], options);

export function predecessor(size: number) {
  const index = continuationSizes.indexOf(size);
  assert.ok(index > 0, "Expected exactly one known room size after 76");
  return continuationSizes[index - 1];
}

interface Director { systemIdlePercent: number; diskFreeGiB: number; pressureLevel: number; memoryFreePercent: number; swapUsedMiB: number; }
/** A passing room still needs additional reserve to enter the next rung. Recheck live while the next room runs. */
export function assertReserve(samples: Director[], initial: Director, telemetry: string, run: string, from: number, to: number) {
  assert.equal(predecessor(to), from);
  assert.ok(samples.length >= 3, "Need three or more CPU and memory samples during the previous room");
  for (const sample of samples) {
    assert.ok(sample.pressureLevel === 1 && sample.memoryFreePercent >= 70 && sample.diskFreeGiB >= 2.1, "Previous Mac memory or disk reserve is too small to advance");
    assert.ok(sample.swapUsedMiB <= initial.swapUsedMiB + 32, "Previous Mac swap grew too far to advance");
    // Budget a proportionate increase in all observed busy CPU, including unrelated work, as an admission margin.
    assert.ok(sample.systemIdlePercent >= 45 && 100 - (100 - sample.systemIdlePercent) * to / from >= 35, "Previous Mac CPU reserve is too small for this increment");
  }
  const rows = telemetry.trim().split("\n").map(line => JSON.parse(line));
  const enrolled = rows.findIndex(row => row.reachable && row.sample?.browser);
  assert.ok(enrolled >= 0 && rows.length - enrolled >= 3);
  for (const row of rows.slice(enrolled)) {
    const s = row.sample;
    assert.ok(row.run === run && row.host === "win-univer" && row.reachable && !row.stale && s?.host === row.host && s.run === run && s.browser && s.state.status === "running", "Previous Linux telemetry is incomplete");
    assert.ok(s.rendererCrashes === 0 && s.browserDisconnects === 0 && !s.state.dockerOom);
    const c = s.counters;
    assert.ok(c.oomKills === 0 && c.taskMaxEvents === 0 && c.memoryBytes < 0.75 * c.memoryLimitBytes && c.shmUsedKiB < 0.75 * c.shmSizeKiB, "Previous Linux receiver did not retain its reserve");
  }
}

function main() {
  const [id, target, dir] = process.argv.slice(2);
  assert.match(id, /^[1-9][0-9]{0,14}$/);
  assert.ok(id !== process.env.GITHUB_RUN_ID);
  const next = Number(target), prev = predecessor(next);
  const record = get("runs/" + id);
  const expectedHead = prev === 76 ? firstDirector : process.env.GITHUB_SHA;
  const expectedBranch = prev === 76 ? "wp/private-meet-bounded-lan" : "wp/private-meet-bounded-continuation";
  assert.ok(record.id === Number(id) && record.workflow_id === 432471513 && record.event === "workflow_dispatch" && record.status === "completed" && record.conclusion === "success");
  assert.ok(record.head_repository.full_name === "dream-num/open-workspace" && record.head_repository.private && record.head_branch === expectedBranch && record.head_sha === expectedHead);
  const attempt = record.run_attempt;
  assert.ok(Number.isSafeInteger(attempt) && attempt > 0);
  const jobs = get("runs/" + id + "/attempts/" + attempt + "/jobs").jobs;
  assert.deepEqual(jobs.map((j: { name: string; runner_name: string; conclusion: string }) => [j.name, j.runner_name, j.conclusion]).sort(),
    [["linux", "win-univer", "success"], ["mac", "leon_mac", "success"]]);
  const artifacts = get("runs/" + id + "/artifacts").artifacts;
  function archive(name: string) {
    const matching = artifacts.filter((r: {name: string; expired: boolean}) => r.name === name && !r.expired);
    assert.equal(matching.length, 1, "Missing or ambiguous enrolled artifact: " + name);
    const entry = matching[0];
    assert.ok(entry.size_in_bytes > 0 && entry.size_in_bytes < options.maxBuffer);
    const data = api("artifacts/" + entry.id + "/zip");
    assert.equal("sha256:" + digest(data), entry.digest);
    const file = join(dir, name + ".zip");
    writeFileSync(file, data, { mode: 0o600 });
    return file;
  }
  const offer = JSON.parse(unzip(archive("private-director"), "offer.json").toString());
  assert.match(offer.hostKey, /^ssh-ed25519 [A-Za-z0-9+/=]{64,100}$/);
  const full = archive("meet-private-full");
  const run = id + "-" + attempt, identity = "director-" + run;
  const save = (name: string, data: string | Buffer) => writeFileSync(join(dir, name), data, { mode: 0o600 });
  save("allowed-signers", identity + " " + offer.hostKey + "\n");
  const manifest = unzip(full, "receipt-digests.txt");
  save("manifest.sig", unzip(full, "receipt-digests.txt.sig"));
  execFileSync("ssh-keygen", ["-Y", "verify", "-f", join(dir, "allowed-signers"), "-I", identity, "-n", "ows-private-meet-receipt", "-s", join(dir, "manifest.sig")], { input: manifest });
  const names = new Set<string>();
  for (const row of manifest.toString().trim().split("\n")) {
    const m = /^([a-f0-9]{64})  \.\/([a-zA-Z0-9][a-zA-Z0-9.-]*)$/.exec(row);
    assert.ok(m && !names.has(m[2]) && m[2] !== "stop.json");
    names.add(m[2]); const data = unzip(full, m[2]);
    assert.equal(digest(data), m[1]); save(m[2], data);
  }
  assert.equal(read(join(dir, "run.txt")).trim(), run);
  assert.equal(read(join(dir, "source.txt")).trim(), workload);
  assert.equal(read(join(dir, "telemetry-source.txt")).trim(), expectedHead);
  const topology = json(join(dir, "topology.json"));
  assert.deepEqual([topology.director, topology.publishers, ...topology.receiverBrowserOrder], ["leon_mac", "leon_mac", "leon_mac", "win-univer"]);
  const room = json(join(dir, "meet-capacity-service-" + prev + ".json"));
  const receipt = checkBoundedStage(dir, prev, room.receiverBrowsers.map((b: { version: string }) => b.version));
  assert.deepEqual(receipt, json(join(dir, "bounded-" + prev + ".json")));
  assertReserve(json(join(dir, "director-" + prev + ".json")), json(join(dir, "director-initial.json")), read(join(dir, "receiver-telemetry.jsonl")), run, prev, next);
  console.log("Verified signed " + prev + "-person physical room and the reserve required for " + next);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
