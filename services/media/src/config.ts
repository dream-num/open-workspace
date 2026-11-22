import { availableParallelism } from "node:os";

/*
 * The media service's start-up configuration, read from its environment once (requirements, section 9.2). The names
 * are the workspace's: a deployment sets the same WORKSPACE_RTC_MEDIA_SECRET on both sides.
 */

export interface MediaConfig {
  /** Where the control endpoint listens: a private address, never one a browser reaches (RTC-023). */
  host: string;
  port: number;
  secret: string;
  /** The address mediasoup binds for media, and the one it tells browsers to send to. */
  listenIp: string;
  announcedAddress?: string;
  /**
   * The ports for media: a range such as 40000-40199 (a port per transport), or, with `webRtcServer`, the first of the
   * pairs of a WebRtcServer, one UDP and one TCP port per worker, which is what firewalls and containers need (RTC-033).
   */
  ports: { min: number; max: number };
  webRtcServer: boolean;
  workers: number;
  logLevel: "debug" | "warn" | "error" | "none";
}

export class ConfigError extends Error {}

export function readConfig(env: Record<string, string | undefined>): MediaConfig {
  const secret = env.WORKSPACE_RTC_MEDIA_SECRET?.trim();
  if (!secret || secret.length < 16) throw new ConfigError("Set WORKSPACE_RTC_MEDIA_SECRET to the secret the workspace has, at least 16 characters long.");
  const port = Number(env.WORKSPACE_RTC_MEDIA_PORT ?? 3020);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new ConfigError("WORKSPACE_RTC_MEDIA_PORT is a port number.");
  const range = (env.WORKSPACE_RTC_PORTS ?? "40000-40199").trim();
  const match = /^(\d+)(?:-(\d+))?$/.exec(range);
  if (!match) throw new ConfigError("WORKSPACE_RTC_PORTS is a range such as 40000-40199, or the first port of a WebRtcServer.");
  const min = Number(match[1]);
  const max = Number(match[2] ?? match[1]);
  if (min < 1024 || max > 65_535 || max < min) throw new ConfigError("WORKSPACE_RTC_PORTS lies between 1024 and 65535, low to high.");
  const workers = Number(env.WORKSPACE_RTC_WORKERS ?? availableParallelism());
  if (!Number.isInteger(workers) || workers < 1) throw new ConfigError("WORKSPACE_RTC_WORKERS is a whole number from 1.");
  const logLevel = (env.WORKSPACE_RTC_LOG_LEVEL ?? "warn") as MediaConfig["logLevel"];
  return {
    host: env.WORKSPACE_RTC_MEDIA_HOST ?? "127.0.0.1", port, secret, listenIp: env.WORKSPACE_RTC_LISTEN_IP ?? "127.0.0.1",
    ...(env.WORKSPACE_RTC_ANNOUNCED_ADDRESS ? { announcedAddress: env.WORKSPACE_RTC_ANNOUNCED_ADDRESS } : {}),
    ports: { min, max }, webRtcServer: env.WORKSPACE_RTC_WEBRTC_SERVER === "true", workers, logLevel,
  };
}
