import type { Page } from "@playwright/test";

type Voice = { name: string; lang: string; localService: boolean; default?: boolean };
type Said = { text: string; voice?: string; local?: boolean; lang: string };
type VoiceFixture = { said: Said[]; speaking: boolean };
/**
 * The device's voices: an object with the shape of the browser's speechSynthesis, which keeps what it is given to
 * say. `localService` is how a browser says that a voice reads on the device; one without it is its maker's service.
 */
export async function deviceVoices(page: Page, voices: Voice[]) {
  await page.addInitScript((voices) => {
    type Utterance = { text: string; voice: { name: string; localService: boolean } | null; lang: string; onend: (() => void) | null; onerror: ((event: { error: string }) => void) | null };
    const fixture: { said: Said[]; speaking: boolean; current?: Utterance } = { said: [], speaking: false };
    const synthesis = {
      get speaking() { return fixture.speaking; }, pending: false, paused: false,
      getVoices: () => voices.map((voice) => ({ voiceURI: voice.name, default: false, ...voice })),
      speak(utterance: Utterance) {
        fixture.said.push({ text: utterance.text, voice: utterance.voice?.name, local: utterance.voice?.localService, lang: utterance.lang });
        fixture.current = utterance;
        fixture.speaking = true;
      },
      cancel() {
        const utterance = fixture.current;
        fixture.current = undefined;
        fixture.speaking = false;
        if (utterance) setTimeout(() => utterance.onerror?.({ error: "canceled" }), 0);
      },
      pause() {}, resume() {}, addEventListener() {}, removeEventListener() {},
    };
    class FixtureUtterance { text: string; voice = null; lang = ""; onend = null; onerror = null; constructor(text: string) { this.text = text; } }
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synthesis });
    Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, writable: true, value: FixtureUtterance });
    Object.defineProperty(window, "fixtureVoice", { value: fixture });
  }, voices);
}
export const voiceFixture = (page: Page) => page.evaluate(() => { const { said, speaking } = (window as unknown as { fixtureVoice: VoiceFixture }).fixtureVoice; return { said, speaking }; });
