import { Agent, request } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

const { page, sessions, users, rooms, rate, duration, device } = workerData;
const half = users.length / 2;

const agent = new Agent({ keepAlive: true, maxSockets: 1200 });

function capability(user, id, input, onFlushed) {
  return new Promise((resolve, reject) => {
    const req = request(page + "/workspace-api/capabilities/" + id, {
      method: "POST", agent, headers: { ...sessions[user], "content-type": "application/json",
        ...(process.env.CHAT_LOAD_TRACE === "1" && id === "chat.message.send" ? { "x-request-id": input.id } : {}),
      },
      signal: AbortSignal.timeout(120_000),
    }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200) reject(new Error(id + " returned " + response.statusCode));
        else {
          try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
        }
      });
    });
    if (onFlushed) req.once("finish", onFlushed);
    req.on("error", reject);
    req.end(JSON.stringify(input));
  });
}

async function observeNotification(user, id, launched) {
  while (Date.now() - launched < 120_000) {
    await sleep(250);
    const entries = await capability(user, "chat.notification.list", {});
    if (entries.some((entry) => entry.message === id)) return Date.now() - launched;
  }
  return null;
}

const samples = [];
const sends = [];
const notifications = [];
async function measureDevices() {
  if (!device) return null;
  await sleep(duration * 500);
  const start = Date.now();
  await Promise.all([
    capability(1, "chat.read.mark", { conversation: device.room, message: device.message }),
    capability(0, "chat.member.remove", { conversation: device.room, user: users[2] }),
  ]);
  return start;
}

const started = Date.now();
const deviceSample = measureDevices().then(started => ({ started }), error => ({ error: error.message }));
for (let n = 0; n < rate * duration; n++) {
  const due = started + n * 1000 / rate;
  if (due > Date.now()) await sleep(due - Date.now());
  const group = n % 2;
  const sender = group * half + Math.floor(n / 2) % half;
  const recipient = group * half + (sender + 1) % half;
  const id = randomUUID();
  const mention = "@" + users[recipient];
  const ref = { kind: "person", id: users[recipient], resource: { workspace: "default", type: "chat.conversation", id: rooms[group] } };
  const launched = Date.now();
  const sample = { id, group, due, launched, flushed: null, sentAt: null, acknowledged: null, error: null };
  samples.push(sample);
  sends.push(capability(sender, "chat.message.send", {
    conversation: rooms[group], id, text: mention + " load " + n,
    mentions: [{ ref, start: 0, length: mention.length }],
  }, () => { sample.flushed = Date.now(); }).then(message => {
    sample.acknowledged = Date.now();
    sample.sentAt = message.sentAt;
  }, error => { sample.error = error.message; }));
  if (n % rate === 0) notifications.push(observeNotification(recipient, id, launched).catch(() => null));
}
await Promise.all(sends);
const done = Date.now();
const deviceResult = await deviceSample;
if (deviceResult.error) throw new Error("Device probe failed: " + deviceResult.error);
parentPort.postMessage({ samples, started, done, notifications: await Promise.all(notifications), deviceStarted: deviceResult.started });

agent.destroy();
