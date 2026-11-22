import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

loadEnvFile(fileURLToPath(new URL("./.env.local", import.meta.url)));
export const base = "http://127.0.0.1:18008";
export function fixtureCredential(name) {
  const value = process.env[name];
  if (!value) throw new Error("Missing fixture setting " + name);
  return value;
}

export async function matrix(method, path, actor, input) {
  const response = await fetch(base + path, {
    method, headers: { ...(actor ? { Authorization: "Bearer " + actor.access_token } : {}), ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    signal: AbortSignal.timeout(12000),
  });
  return { status: response.status, body: await response.json() };
}
export function passed(result, operation) {
  if (result.status >= 400) throw new Error(operation + ": " + result.status + " " + result.body.errcode);
  return result.body;
}
export async function register(username) {
  const password = randomBytes(24).toString("hex");
  const start = await matrix("POST", "/_matrix/client/v3/register", null, { username, password });
  if (start.status === 200) return start.body;
  const next = await matrix("POST", "/_matrix/client/v3/register", null, {
    username,
    password,
    auth: { type: "m.login.registration_token", token: fixtureCredential("M1_PROBE_REGISTRATION_TOKEN"), session: start.body.session },
  });
  return passed(next, "register " + username);
}
export const api = "/_matrix/client/v3";
export const room = (roomId) => api + "/rooms/" + encodeURIComponent(roomId);
const adminFile = new URL("./admin.json", import.meta.url);
export async function admin() {
  try { return JSON.parse(await readFile(adminFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const user = await register("m1probeadmin");
  await writeFile(adminFile, JSON.stringify(user), { mode: 0o600, flag: "wx" });
  return user;
}
