import type { Page } from "@playwright/test";

/*
 * A microphone for the tests of a composer's voice input: a tone from Web Audio in place of the device, so that the
 * page's own capture (its AudioWorklet, the PCM it sends) runs in a browser without a media device. Nothing is
 * recorded and nothing is recognized: the speech stand-in (support/speech-stub.mjs) is told the words.
 */
export async function synthesizedMicrophone(page: Page, origin: string) {
  await page.context().grantPermissions(["microphone"], { origin });
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
      const audio = new AudioContext({ sampleRate: 16000 });
      await audio.resume();
      const gain = audio.createGain();
      gain.gain.value = .16;
      const tone = audio.createOscillator();
      const output = audio.createMediaStreamDestination();
      tone.connect(gain).connect(output);
      tone.start();
      const [track] = output.stream.getAudioTracks();
      const stop = track.stop.bind(track);
      // The tone runs until the page lets go of the track, as a device's capture does.
      track.stop = () => { stop(); tone.stop(); tone.disconnect(); gain.disconnect(); void audio.close(); };
      return output.stream;
    } });
  });
}
