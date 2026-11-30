import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const state = process.env.N0_STATE!;
export const macOffer = JSON.parse(readFileSync(join(state, "mac-offer.json"), "utf8"));

function port(value: unknown) {
  const n = Number(value);
  assert.ok(Number.isInteger(n) && n > 1023 && n <= 65535);
  return n;
}
function urlPort(value: string) {
  const url = new URL(value.includes("://") ? value : "tcp://" + value);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "the shared service must use a rehearsal loopback");
  return port(url.port || (url.protocol === "postgres:" ? 5432 : ""));
}

async function sshListening() {
  for (let n = 0; n < 120; n++) {
    const ready = await new Promise<boolean>((resolve) => {
      const probe = connect({ host: macOffer.ip, port: port(macOffer.ssh) });
      probe.setTimeout(1200);
      for (const name of ["error", "timeout", "connect"])
        probe.once(name, () => { probe.destroy(); resolve(name === "connect"); });
    });
    if (ready) return;
    await delay(1500);
  }
  throw new Error("The private Mac listener did not become available");
}

export async function startPhysicalMember(t, member, common, stores, firstPort, version) {
  assert.equal(process.platform, "linux");
  assert.equal(process.env.RUNNER_NAME, "win-univer");
  const node = JSON.parse(readFileSync(join(member.data, "cluster", "node.json"), "utf8"));
  const forward = [port(macOffer.api), port(macOffer.control)];
  const reverse = [...new Set([urlPort(stores.WORKSPACE_DATABASE_URL), urlPort(stores.WORKSPACE_S3_ENDPOINT),
    port(process.env.N0_MAIL_PORT), port(firstPort), ...node.control.map(urlPort)].filter(p => !forward.includes(p)))];
  assert.ok(reverse.length >= 4 && reverse.length <= 8);
  const pub = readFileSync(join(state, "client.pub"), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  const map = join(state, "linux-public.json");
  writeFileSync(map + ".tmp", JSON.stringify({ reverse, pub }), { mode: 0o600 });
  renameSync(map + ".tmp", map);
  await sshListening();

  const args = ["-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=8",
    "-o", "ServerAliveCountMax=3", "-o", "UserKnownHostsFile=" + join(state, "hosts"),
    "-i", join(state, "client"), "-p", String(port(macOffer.ssh))];
  for (const p of forward) args.push("-L", `127.0.0.1:${p}:127.0.0.1:${p}`);
  for (const p of reverse) args.push("-R", `127.0.0.1:${p}:127.0.0.1:${p}`);
  args.push(macOffer.owner + "@" + macOffer.ip, "start-qualified-member");
  const peer = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
  const exit = new Promise<{code: number | null, signal: string | null}>((resolve, reject) => {
    peer.once("error", reject);
    peer.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: peer.stdout });
  const err = createInterface({input: peer.stderr});
  err.on("line", line => {
    if (/^(ssh:|Warning: remote port forwarding failed|bind |channel_setup_fwd_listener_tcpip:|Permission denied|Host key verification failed|Connection closed|channel \d+: open failed)/.test(line))
      process.stderr.write(line.slice(0, 190) + "\n");
    if (line.startsWith("N0_PEER_ERROR ")) process.stderr.write(line.slice(0, 300) + "\n");
  });
  const ready = new Promise<boolean>(resolve => lines.on("line", line => {
    if (line.includes("N0_MAC_API_READY")) resolve(true);
  }));
  t.after(async () => {
    peer.stdin.end("CLOSE\n");
    const left = await Promise.race([exit, delay(7000, false, { ref: false })]);
    if (!left && peer.exitCode === null) peer.kill("SIGTERM");
    await exit;
    lines.close(); err.close();
  });
  peer.stdin.on("error", () => {});
  peer.stdin.write(JSON.stringify({ node, common, version, api: port(macOffer.api) }) + "\n");
  const started = await Promise.race([ready, exit.then(() => false), delay(70_000, false, { ref: false })]);
  assert.equal(started, true, "the verified Mac peer must serve its joined API");
  t.diagnostic("N0_PROOF private paired runner started native darwin arm64 API and worker");
  return { ...member, port: macOffer.api, release: version };
}
