/** A direct address can start a new clause in a final utterance. */
export function addressedTask(name: string, utterance: string): string | undefined {
  const words = utterance.trim().normalize("NFC");
  const literalName = name.trim().normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!literalName) return undefined;
  const clause = "(?:^|[,;.!?\\u3001\\u3002\\uff0c\\uff01\\uff1f\\uff1b]\\s*)";
  const address = new RegExp(clause + "(?:(?:hey|hi|okay|ok)[\\s,]+)?" + literalName, "iu").exec(words);
  if (!address) return undefined;
  const rest = words.slice(address.index + address[0].length);
  if (!rest) return "";
  const separator = /^[\s,:;.!?\u3001\u3002\uff0c\uff01\uff1f\uff1a\uff1b]+/u.exec(rest);
  if (separator) return rest.slice(separator[0].length).trim();
  // Chinese ASR may join the name directly to “please” or “help me” without a space or a comma.
  if (/^(?:\u8bf7|\u8acb|\u5e2e\u6211|\u5e6b\u6211)/u.test(rest)) return rest;
  return undefined;
}

interface CaptureEvents {
  phase(value: "starting" | "listening" | "transcribing"): void;
  meter(seconds: number, level: number): void;
  words(text: string): void;
  result(text: string, ending: "review" | "send", language?: string, reachedLimit?: boolean): void;
  failed(problem: string, text: string, detail?: string): void;
}
interface Capture { stop(): void; cancel(): void }

export interface WakeDependencies {
  name: string;
  now(): number;
  capture(events: CaptureEvents): Capture;
  id(): string;
  submit(utterance: string, prompt: string): Promise<void>;
  phase(value: "starting" | "listening" | "transcribing"): void;
  waiting(value: boolean): void;
  failed(detail?: string): void;
}

/** One final per microphone turn. Superseded or interrupted recognizers cannot submit late results. */
export function listenForWakeName(deps: WakeDependencies) {
  let open = true;
  let turn: Capture | undefined;
  let serial = 0;
  let followUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clearFollow() {
    clearTimeout(timer);
    if (followUntil) deps.waiting(false);
    followUntil = 0;
  }
  function stop() {
    if (!open) return;
    open = false;
    ++serial;
    clearFollow();
    turn?.cancel();
  }
  function capture() {
    if (!open) return;
    const current = ++serial;
    const utterance = deps.id();
    const active = () => open && serial === current;
    let lastVoice: number | undefined;
    let following = false;
    turn = deps.capture({
      phase(value) { if (active()) deps.phase(value); },
      words() { /* Interim words are neither displayed nor acted on. */ },
      meter(seconds, level) {
        if (!active()) return;
        if (level > 0.018) {
          if (lastVoice === undefined && followUntil && deps.now() < followUntil) {
            following = true;
            clearFollow();
          }
          lastVoice = seconds;
        }
        else if (lastVoice !== undefined && seconds - lastVoice >= 2) turn?.stop();
      },
      result(text, _ending, _language, limit) {
        if (!active()) return;
        ++serial;
        const addressed = limit ? undefined : addressedTask(deps.name, text);
        const prompt = addressed ?? (!limit && following ? text.trim() : undefined);
        clearFollow();
        if (addressed === "") {
          // The next utterance must begin within ten seconds. Its transcription can finish later.
          followUntil = deps.now() + 10_000;
          deps.waiting(true);
          timer = setTimeout(clearFollow, 10_000);
        }
        if (prompt) void deps.submit(utterance, prompt).catch(error => {
          if (open) { stop(); deps.failed(error instanceof Error ? error.message : undefined); }
        });
        capture();
      },
      failed(_problem, _text, detail) {
        if (!active()) return;
        stop();
        deps.failed(detail);
      },
    });
  }
  capture();
  return stop;
}
