import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { api } from "./accounts";

/*
 * The optional media service (services/media) for the end-to-end tests of calls: installed on first use with its own
 * lockfile, as a deployment installs it apart from the workspace, started on a port of its own with a secret made for
 * the run, and handed to the workspace server through its test hook (WORKSPACE_TESTING), as WORKSPACE_RTC_MEDIA_URL and
 * WORKSPACE_RTC_MEDIA_SECRET would be. Its media listens on this machine's loopback address, which Chrome reaches
 * with --allow-loopback-in-peer-connection. mediasoup's install script fetches the prebuilt worker of the platform it
 * runs on (os.platform() and os.arch(): Linux x64 and arm64, macOS on Apple silicon, Windows x64), so the same
 * lockfile serves Linux and the Mac; the paths and signals here are the same on both.
 */

const directory = fileURLToPath(new URL("../../services/media/", import.meta.url));
export const SECRET = `media-secret-for-tests-${process.pid}`;

export interface MediaService { url: string; port: number; process: ChildProcess; stop(): Promise<void> }

export function installMedia() {
  if (existsSync(`${directory}node_modules/mediasoup/worker/out/Release/mediasoup-worker`)) return;
  execFileSync("pnpm", ["install", "--ignore-workspace", "--frozen-lockfile"], { cwd: directory, stdio: "inherit" });
}

/** Starts the media service; `port` keeps the control port of one started before, as a restart does. */
export async function startMedia(port = 0, ports = "47200-47299"): Promise<MediaService> {
  installMedia();
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "src/main.ts"], {
    cwd: directory, stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, WORKSPACE_RTC_MEDIA_SECRET: SECRET, WORKSPACE_RTC_MEDIA_PORT: String(port), WORKSPACE_RTC_PORTS: ports, WORKSPACE_RTC_WORKERS: "1", WORKSPACE_RTC_LISTEN_IP: "127.0.0.1" },
  });
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout! }).once("line", resolve);
    child.once("exit", (code) => reject(new Error(`The media service stopped at once (${code}).`)));
  });
  const started = JSON.parse(line) as { port: number };
  return {
    url: `http://127.0.0.1:${started.port}`, port: started.port, process: child,
    stop: () => new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill("SIGKILL"); }),
  };
}

/** Points the workspace server at a media service, as a signed-in person of its tests; nothing, to have none. */
export async function useMedia(page: Page, media: MediaService | undefined) {
  const response = await page.request.post(api("testing/rtc/media"), { data: media ? { url: media.url, secret: SECRET } : {} });
  expect(response.status(), await response.text()).toBe(204);
}

/** Chrome with a fake camera and microphone, its own permission prompts answered yes, and media to this machine allowed. */
export const fakeMedia = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--allow-loopback-in-peer-connection", "--autoplay-policy=no-user-gesture-required"];

/** Whether a page shows a remote video that is playing frames, other than one marked stale before. */
export const remoteVideoPlays = (page: Page, kind = "camera") => page.waitForFunction((which) =>
  [...document.querySelectorAll<HTMLVideoElement>(`video[data-remote="${which}"]`)].some((video) => !video.dataset.stale && video.videoWidth > 0 && video.currentTime > 0.2), kind, { timeout: 30_000 });
/** Marks the remote videos a page shows now, so that only ones set up after count as playing. */
export const markStale = (page: Page) => page.evaluate(() => { for (const video of document.querySelectorAll<HTMLVideoElement>("video[data-remote]")) video.dataset.stale = "1"; });
/** Whether a page receives a remote audio track that is live. */
export const remoteAudioLive = (page: Page) => page.waitForFunction(() =>
  [...document.querySelectorAll<HTMLAudioElement>("audio[data-remote=audio]")].some((audio) => (audio.srcObject as MediaStream | null)?.getAudioTracks().some((track) => track.readyState === "live")), undefined, { timeout: 30_000 });
