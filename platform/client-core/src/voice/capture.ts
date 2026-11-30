import { VOICE_AUDIO } from "@open-workspace/core/voice";

export interface AudioFrame { pcm: ArrayBuffer; level: number }
export interface Microphone {
  /** Captures the worklet's remaining samples, then releases the input device. */
  finish(): Promise<void>;
  /** Drops buffered samples and releases the device immediately. */
  cancel(): void;
}

/** Open in response to the microphone gesture; the caller owns cancellation even during the permission prompt. */
export async function openMicrophone(signal: AbortSignal, frame: (part: AudioFrame) => void, interrupted: () => void, input?: MediaStreamTrack): Promise<Microphone> {
  signal.throwIfAborted();
  if (!globalThis.AudioContext || (!input && !navigator.mediaDevices?.getUserMedia)) throw new DOMException("Microphone unavailable", "NotSupportedError");
  if (input && (input.kind !== "audio" || input.readyState !== "live" || input.muted || !input.enabled)) throw new DOMException("Microphone inactive", "InvalidStateError");
  const context = new AudioContext({ sampleRate: VOICE_AUDIO.sampleRate });
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let worklet: AudioWorkletNode | undefined;
  let stopped = false;
  let permission: PermissionStatus | undefined;
  const watching = new AbortController();
  let finish: (() => void) | undefined;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", cancel);
    context.onstatechange = null;
    if (permission) permission.onchange = null;
    source?.disconnect();
    worklet?.disconnect();
    worklet?.port.close();
    watching.abort();
    if (!input) stream?.getTracks().forEach(track => track.stop());
    void context.close().catch(() => undefined);
    finish?.();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Resume from the original gesture. A late browser permission grant must still release the track after cancellation.
    const ready = context.resume();
    void ready.catch(() => undefined);
    // A call lends its active microphone. Finishing transcription must leave its track and producer running.
    stream = input ? new MediaStream([input]) : await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
    if (stopped) { if (!input) stream.getTracks().forEach(track => track.stop()); signal.throwIfAborted(); }
    await ready;
    await context.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url));
    signal.throwIfAborted();
    worklet = new AudioWorkletNode(context, "workspace-voice-pcm", { channelCount: 1, channelCountMode: "explicit" });
    worklet.port.onmessage = event => {
      if (event.data === "stopped") { cancel(); return; }
      if (!stopped) frame(event.data as AudioFrame);
    };
    for (const track of stream.getAudioTracks()) {
      const lost = () => { if (!stopped) interrupted(); };
      track.addEventListener("ended", lost, { once: true, signal: watching.signal });
      track.addEventListener("mute", lost, { once: true, signal: watching.signal });
    }
    if (navigator.permissions) {
      void navigator.permissions.query({ name: "microphone" as PermissionName }).then(status => {
        if (stopped) return;
        permission = status;
        permission.onchange = () => { if (status.state === "denied") interrupted(); };
        if (status.state === "denied") interrupted();
      }).catch(() => undefined);
    }
    context.onstatechange = () => { if (!stopped && context.state !== "running") interrupted(); };
    source = context.createMediaStreamSource(stream);
    source.connect(worklet);
    // The processor leaves the output silent. Connecting it keeps it in the rendering graph.
    worklet.connect(context.destination);
    return { cancel, finish: () => {
      if (stopped) return Promise.resolve();
      return new Promise<void>(resolve => {
        const timeout = setTimeout(cancel, 200);
        finish = () => { clearTimeout(timeout); resolve(); };
        worklet!.port.postMessage("stop");
      });
    } };
  } catch (error) {
    cancel();
    throw error;
  }
}
