// One local diagnostic sender only. Never retain media, addresses or session identifiers.
import { createSocket, type RemoteInfo } from "node:dgram";
import { networkInterfaces } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { feedbackClock } from "./meet-feedback.ts";

const loopback = "127.0.0.1";
const socket = createSocket("udp4");
const delay = monitorEventLoopDelay({ resolution: 10 });
let sender: RemoteInfo | undefined;
const clock = feedbackClock();
// Chrome can bind a local interface when sending to a loopback candidate.
const local = new Set(Object.values(networkInterfaces()).flat().map(link => link?.address));
socket.on("message", (packet, from) => {
  if (!local.has(from.address)) return;
  const now = performance.now();
  if (from.address === loopback && from.port === workerData.port) {
    if (!sender) return;
    socket.send(packet, sender.port, sender.address);
    clock.receive(packet, now);
    return;
  }
  if (!sender && packet.length >= 20 && packet.readUInt16BE(0) === 1 && packet.readUInt32BE(4) === 0x2112a442) sender = from;
  if (from.port !== sender?.port || from.address !== sender.address) return;
  socket.send(packet, workerData.port, loopback);
  clock.send(packet, now);
});
socket.bind(0, loopback, () => {
  delay.enable();
  parentPort!.postMessage({ port: socket.address().port });
});
parentPort!.on("message", () => {
  parentPort!.postMessage({ ...clock.sample(performance.now()), loopMaxMs: delay.count ? Math.round(delay.max / 1e6) : null });
  delay.reset();
});
