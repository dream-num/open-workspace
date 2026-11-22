import { Agent, request } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

const { page, sessions, users, rooms, rate, duration } = workerData;
const half = users.length / 2;

const agent = new Agent({ keepAlive: true, maxSockets: 1200 });

function capability(user, id, input, onFlushed) {
  return new Promise((resolve, reject) => {
    const req = request(page + "/workspace-api/capabilities/" + id, {
      method: "POST", agent, headers: { ...sessions[user], "content-type": "application/json" },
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
const started = Date.now();
for (let n = 0; n < rate * duration; n++) {
  const due = started + n * 1000 / rate;
  if (due > Date.now()) await sleep(due - Date.now());
  const group = n % 2;
  const sender = group * half + Math.floor(n / 2) % half;
  const recipient = group * half + (sender + 1) % half;
  const id = randomUUID();
  const mention = "@" + users[recipient];
  const launched = Date.now();
  const sample = { id, group, due, launched, flushed: null, acknowledged: null, error: null };
  samples.push(sample);
  sends.push(capability(sender, "chat.message.send", {
    conversation: rooms[group], id, text: mention + " load " + n,
    mentions: [{ user: users[recipient], start: 0, length: mention.length }],
  }, () => { sample.flushed = Date.now(); }).then(() => { sample.acknowledged = Date.now(); }, error => { sample.error = error.message; }));
  if (n % rate === 0) notifications.push(observeNotification(recipient, id, launched).catch(() => null));
}
await Promise.all(sends);
parentPort.postMessage({ samples, started, done: Date.now(), notifications: await Promise.all(notifications) });

agent.destroy();
