import { hostname } from "node:os";
import { isIP } from "node:net";
import { CALL_VOICE_RPC } from "@open-workspace/core/call-voice-service";
import { opusCodec } from "./codec.ts";
import { createCallVoice } from "./registry.ts";
import { serveCallVoice } from "./server.ts";

/*
 * Starts the call voice service from its own start-up configuration (services/call-voice/README.md). The secret is
 * the one the workspace has as `rtc.callVoiceSecret`; it is read here and never printed.
 */

const env = process.env;
const fail = (message: string): never => { console.error(message); process.exit(1); };
const secret = env.WORKSPACE_RTC_CALL_VOICE_SECRET?.trim() ?? "";
if (Buffer.byteLength(secret) < CALL_VOICE_RPC.secretBytes) fail(`Set WORKSPACE_RTC_CALL_VOICE_SECRET to the secret the workspace has, of at least ${CALL_VOICE_RPC.secretBytes} bytes.`);
const whole = (name: string, fallback: number, least = 1, most = Number.MAX_SAFE_INTEGER) => {
  const text = env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= least && value <= most ? value : fail(`${name} is a whole number from ${least}${most === Number.MAX_SAFE_INTEGER ? "" : " to " + most}.`);
};
function ports(): [number, number] {
  const found = /^(\d{1,5})-(\d{1,5})$/.exec(env.WORKSPACE_CALL_VOICE_PORTS?.trim() || "53000-53999");
  const first = Number(found?.[1]), last = Number(found?.[2]);
  if (!found || first < 1024 || last > 65535 || last < first) return fail("WORKSPACE_CALL_VOICE_PORTS is a range such as 53000-53999.");
  return [first, last];
}
const address = (name: string, fallback: string) => {
  const value = env[name]?.trim() || fallback;
  return isIP(value) ? value : fail(`${name} is an IP address.`);
};

const log = (line: string) => console.error(line);
const codec = env.WORKSPACE_CALL_VOICE_CODEC?.trim() === "none" ? undefined : opusCodec(log);
const receiveIp = address("WORKSPACE_CALL_VOICE_RECEIVE_IP", "127.0.0.1");
const service = createCallVoice({
  codec, nodeId: env.WORKSPACE_CALL_VOICE_NODE?.trim() || hostname(), receiveIp, listenIp: address("WORKSPACE_CALL_VOICE_LISTEN_IP", receiveIp), ports: ports(),
  capacity: { sessions: whole("WORKSPACE_CALL_VOICE_SESSIONS", 64), tracks: whole("WORKSPACE_CALL_VOICE_TRACKS", 512) },
  voiceLevel: whole("WORKSPACE_CALL_VOICE_LEVEL", 50, 0, 127), hangoverMs: whole("WORKSPACE_CALL_VOICE_HANGOVER_MS", 200, 20, 2000),
  sessionIdleSeconds: whole("WORKSPACE_CALL_VOICE_SESSION_IDLE_SECONDS", 60, 5), log,
});
const app = serveCallVoice({ service, secret, log });
const port = await app.listen(whole("PORT", 3070, 0), env.HOST ?? "127.0.0.1");
console.log(`The call voice service listens on port ${port} and hears tracks as ${codec ? `Opus or PCM (${codec.name} ${codec.version})` : "Opus only, without a codec"}.`);
const stop = () => { void app.close().then(() => process.exit(0)); };
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, stop);
if (process.send) {
  process.once("disconnect", stop);
  process.send("ready");
}
