/*
 * The one way a module gets a picture of the screen (CAP-001). Sharing a screen in a call, taking a still for a
 * message and recording all start from the same step: the person picks a tab, a window or a screen, and the client
 * gets a stream. Only that step differs between a browser and a desktop shell, so it is an interface here and the
 * rest is written once: a shell installs its own source, with its own picker, and no caller changes.
 *
 * The browser's source wraps getDisplayMedia. The browser's own picker chooses what is captured, a page cannot draw a
 * selection over the desktop or listen for a shortcut outside its tab, and the capabilities say so.
 * `pnpm check` (scripts/capture.mjs) keeps getDisplayMedia out of every other folder.
 */

export type CaptureKind = "tab" | "window" | "screen";
/** What the picture is for: `share` goes on being sent, `still` takes one frame, `record` is kept as a file. */
export type CapturePurpose = "share" | "still" | "record";
/** Why there is no stream. `dismissed` is the person closing the picker, or refusing: a browser tells the two as one. */
export type CaptureProblem = "unsupported" | "dismissed" | "busy" | "failed";

export interface CaptureCapabilities {
  tab: boolean; window: boolean; screen: boolean;
  /** A selection drawn over the desktop before anything is captured. */
  region: boolean;
  /** A shortcut that works while another application is in front. */
  globalShortcut: boolean;
  /** The source shows a picker of its own in place of the browser's. */
  ownPicker: boolean;
  /** The sound that can come with the picture: of a tab only, or of the whole system. */
  sound: "none" | "tab" | "system";
}

export interface CaptureRequest {
  purpose: CapturePurpose;
  /** Ask for the sound of what is picked, where the source has it. */
  sound?: boolean;
  /** What the picker opens on. A hint: the person still picks. */
  prefer?: CaptureKind;
  /** Whether this tab may be picked. Left out, the browser's own default holds. */
  excludeSelf?: boolean;
}

export interface Captured { stream: MediaStream; kind?: CaptureKind; label?: string }
export type CaptureResult = Captured | { problem: CaptureProblem };

export interface CaptureSource {
  capabilities(): CaptureCapabilities;
  pick(request: CaptureRequest): Promise<CaptureResult>;
}

const SURFACES: Record<CaptureKind, string> = { tab: "browser", window: "window", screen: "monitor" };
const KINDS: Record<string, CaptureKind> = { browser: "tab", window: "window", monitor: "screen" };

/**
 * What the browser is asked for. A call's sharing asks for exactly what it always did, a picture and its sound, so
 * moving it here changes nothing. The other hints are Chrome's, ignored where a browser does not know them: a still
 * never follows the person to another tab, and a still or a recording keeps the focus on this tab after the pick, so
 * that what was started here is finished here.
 */
export function displayMediaOptions(request: CaptureRequest): Record<string, unknown> {
  // A 5K desktop can exceed the encoder's frame size even when the codec is supported. Let the browser
  // scale recordings to the 1080p target of SCREEN_BITS, leaving screenshots and call sharing untouched.
  const video: MediaTrackConstraints = request.prefer ? { displaySurface: SURFACES[request.prefer] } : {};
  if (request.purpose === "record") {
    video.width = { max: 1920 };
    video.height = { max: 1080 };
    video.frameRate = { max: 30 };
  }
  return {
    video: request.prefer || request.purpose === "record" ? video : true,
    audio: request.sound ?? false,
    ...(request.excludeSelf === undefined ? {} : { selfBrowserSurface: request.excludeSelf ? "exclude" : "include" }),
    ...(request.purpose === "still" ? { surfaceSwitching: "exclude" } : {}),
    ...(request.purpose !== "share" && request.sound ? { systemAudio: "include" } : {}),
  };
}

/** A refusal and a closed picker both arrive as NotAllowedError, so both are `dismissed`: nothing went wrong. */
export function captureProblemOf(error: unknown): CaptureProblem {
  const name = (error as { name?: string } | undefined)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "dismissed";
  if (name === "NotReadableError" || name === "AbortError") return "busy";
  return "failed";
}

export const captureKindOf = (displaySurface: string | undefined): CaptureKind | undefined => displaySurface ? KINDS[displaySurface] : undefined;

interface FocusController { setFocusBehavior?(behavior: "no-focus-change" | "focus-captured-surface"): void }

function webSource(): CaptureSource {
  const media = () => typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  const supported = () => Boolean(media()?.getDisplayMedia);
  return {
    capabilities: () => ({
      tab: supported(), window: supported(), screen: supported(),
      region: false, globalShortcut: false, ownPicker: false,
      sound: supported() ? "tab" : "none",
    }),
    async pick(request) {
      const devices = media();
      if (!devices?.getDisplayMedia) return { problem: "unsupported" };
      const options = displayMediaOptions(request);
      // Chrome brings what was picked to the front unless told not to, which would take the person away from the
      // message or the recording they are making here. The call must come before the picker answers.
      const Controller = (globalThis as { CaptureController?: new () => FocusController }).CaptureController;
      if (request.purpose !== "share" && Controller) {
        try {
          const controller = new Controller();
          controller.setFocusBehavior?.("no-focus-change");
          options.controller = controller;
        } catch { /* An older browser without the control: the pick still works. */ }
      }
      try {
        const stream = await devices.getDisplayMedia(options as DisplayMediaStreamOptions);
        const [video] = stream.getVideoTracks();
        const kind = captureKindOf((video?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface);
        return { stream, ...(kind ? { kind } : {}), ...(video?.label ? { label: video.label } : {}) };
      } catch (error) {
        return { problem: captureProblemOf(error) };
      }
    },
  };
}

let installed: CaptureSource | undefined;

/** The capture source of this client: the browser's, unless a shell installed its own. */
export const captureSource = (): CaptureSource => installed ??= webSource();

/** A shell that has its own picker puts it here before the page starts (a desktop client, or a test). */
export function installCaptureSource(source: CaptureSource | undefined) { installed = source; }

/** Whether anything can be picked at all: a phone's browser cannot. */
export function canCapture() {
  const { tab, window, screen } = captureSource().capabilities();
  return tab || window || screen;
}

export function stopCapture(stream: MediaStream | undefined) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

/**
 * One frame of a stream as a canvas, at the stream's own size. The first frames after a pick can be blank, so the
 * second painted frame is taken where the browser says when frames are painted, and a short wait stands in elsewhere.
 */
export async function grabFrame(stream: MediaStream): Promise<HTMLCanvasElement> {
  const [track] = stream.getVideoTracks();
  if (!track || track.readyState !== "live") throw new Error("The shared window was closed.");
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    // A window can close or stop producing frames before playback starts. Bound the whole wait.
    const painted = (video as HTMLVideoElement & { requestVideoFrameCallback?(callback: () => void): number }).requestVideoFrameCallback?.bind(video);
    await Promise.race([
      video.play().then(() => new Promise<void>((done) => {
        if (painted) painted(() => painted(() => done()));
        else setTimeout(done, 250);
      })),
      new Promise<void>((done) => setTimeout(done, 1500)),
    ]);
    if (track.readyState !== "live" || video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) throw new Error("The picture has no size.");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    return canvas;
  } finally {
    video.pause();
    video.srcObject = null;
  }
}
