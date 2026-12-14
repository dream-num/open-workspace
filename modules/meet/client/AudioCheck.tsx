import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Volume2 } from "@open-workspace/client-core/ui/icons";

/** Route before playback so a failed headset selection cannot send the call to another output. */
export async function routeSpeaker(element: HTMLAudioElement, sink = "") {
  if ((element.sinkId ?? "") !== sink) await element.setSinkId(sink);
}

/** Play a short local tone through the same output path as incoming speech. No microphone or publisher. */
export function SpeakerTest({ sink, compact }: { sink?: string; compact?: boolean }) {
  const t = useT();
  const player = useRef<HTMLAudioElement>(null);
  const current = useRef<AudioContext | undefined>(undefined);
  const [state, setState] = useState<"idle" | "playing" | "error">("idle");
  useEffect(() => {
    const element = player.current;
    setState("idle");
    return () => {
      if (element) element.srcObject = null;
      void current.current?.close();
      current.current = undefined;
    };
  }, [sink]);

  async function test() {
    const element = player.current;
    if (!element || current.current) return;
    setState("playing");
    let audio: AudioContext | undefined;
    try {
      audio = new AudioContext();
      current.current = audio;
      const output = audio.createMediaStreamDestination();
      const note = audio.createOscillator();
      const gain = audio.createGain();
      note.connect(gain).connect(output);
      element.srcObject = output.stream;
      await Promise.all([audio.resume(), routeSpeaker(element, sink)]);
      if (current.current !== audio) return;
      const start = audio.currentTime;
      note.frequency.setValueAtTime(440, start);
      note.frequency.setValueAtTime(660, start + 0.35);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.12, start + 0.03);
      gain.gain.linearRampToValueAtTime(0, start + 0.85);
      note.start(start);
      note.stop(start + 1);
      await Promise.all([element.play(), new Promise<void>(resolve => { note.onended = () => resolve(); })]);
      if (current.current === audio) setState("idle");
    } catch {
      if (current.current === audio) setState("error");
    } finally {
      if (current.current === audio) {
        element.srcObject = null;
        current.current = undefined;
        void audio?.close();
      }
    }
  }

  const label = t(state === "playing" ? "meet.devices.testing" : "meet.devices.test");
  return <div className={compact ? "mg-test-icon" : "mg-speaker-test"}>
    <audio ref={player}/>
    <button type="button" aria-label={label} title={compact ? label : undefined} disabled={state === "playing"} onClick={() => void test()}>
      <Volume2 size={18}/>{!compact && label}
    </button>
    {state === "error" && <p role="alert">{t("meet.devices.testFailed")}</p>}
  </div>;
}

/** Read the existing preview only. Never connect microphone audio to the output. */
export function MicrophoneLevel({ track }: { track?: MediaStreamTrack }) {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = bar.current;
    if (!element || !track || typeof AudioContext === "undefined") return;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const samples = new Float32Array(analyser.fftSize);
    context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      element.style.transform = `scaleX(${Math.sqrt(Math.min(1, peak))})`;
    }, 50);
    return () => {
      window.clearInterval(timer);
      void context.close();
    };
  }, [track]);
  return <span className="mg-mic-level" aria-hidden="true"><span ref={bar}/></span>;
}
