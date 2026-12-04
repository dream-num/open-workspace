import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CapabilityRefusal, callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ClosedCaption } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { CallLiveMessage, Caption } from "@open-workspace/core/call-agent";
import { createCaptionStore } from "./call/captions";
import { Avatar } from "./common";

/*
 * Captions in a call (MA2; AGH-113, AGH-303; docs/design/agent-host.md, section 7), as Google Meet shows them
 * (docs/ui/meet.md, Captions): a button in the call's controls that a person turns on for themselves, and a band
 * above the controls with each speaker's picture, name and words. Nobody else is told, and nothing is kept once they
 * are off. Where the organization or the deployment cannot caption the call, the button is disabled with the reason.
 */

/** Names a capability's id, which looks like a message id and is not one (as Chat's api.ts does). */
const capability = (id: string) => id;
const CAPTIONS_SET = capability("meet.captions.set");

/** Whether the person may turn captions on now, and why not, as the capability's own availability says. */
async function captionsAvailability(): Promise<string | undefined> {
  const response = await fetch(routes.capabilities, { cache: "no-store" });
  if (!response.ok) return undefined;
  const entry = (await response.json() as CatalogEntry[]).find((each) => each.id === CAPTIONS_SET);
  if (!entry) return "";
  return entry.availability.state === "ready" ? undefined : entry.availability.reason ?? "";
}

export interface CallCaptions {
  on: boolean;
  busy: boolean;
  /** Why captions cannot be turned on now; `undefined` when they can. */
  why?: string;
  captions: readonly Caption[];
  /** The call's live messages, from the call's media session. */
  live(messages: CallLiveMessage[]): void;
  toggle(): Promise<void>;
}

const permanentRefusal = (error: unknown) =>
  error instanceof CapabilityRefusal && (error.code === "not_configured" || error.code === "not_enabled" || error.code === "unsupported" || error.code === "forbidden");

export function useCallCaptions(call: string | undefined, onProblem?: (message: string | undefined) => void): CallCaptions {
  const t = useT();
  const [store] = useState(() => createCaptionStore());
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string>();
  const reading = useRef(false);
  reading.current = on;
  const captions = useSyncExternalStore(store.subscribe, store.state, store.state);
  useEffect(() => {
    if (!call) return;
    let active = true;
    void captionsAvailability().then((reason) => { if (active) setWhy(reason === undefined ? undefined : reason || t("meet.captions.unavailable")); }, () => undefined);
    return () => { active = false; };
  }, [call, t]);
  // A line that was final a while ago goes, as in Google Meet's band.
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(() => store.expire(), 1000);
    return () => window.clearInterval(timer);
  }, [on, store]);
  useEffect(() => () => store.clear(), [store, call]);
  const live = useCallback((messages: CallLiveMessage[]) => {
    if (!reading.current) return;
    for (const message of messages) if (message.type === "caption") store.add(message.caption);
  }, [store]);
  const toggle = useCallback(async () => {
    if (!call) return;
    setBusy(true);
    onProblem?.(undefined);
    try {
      const answer = await callCapability<{ on: boolean }>(CAPTIONS_SET, { call, on: !reading.current });
      setOn(answer.on);
      if (!answer.on) store.clear();
    } catch (error) {
      const message = errorText(error);
      // Permanent refusals disable the button with the reason; transient failures notify and allow retrying.
      if (permanentRefusal(error) || !onProblem) setWhy(message);
      onProblem?.(message);
    } finally { setBusy(false); }
  }, [call, onProblem, store]);
  return { on, busy, why, captions, live, toggle };
}

/** The button in the call's controls: 56×48, on as `#a8c7fa` with `#062e6f` (docs/ui/meet.md, Control bar). */
export function CaptionsButton({ captions, disabled }: { captions: CallCaptions; disabled?: string }) {
  const t = useT();
  const label = t(captions.on ? "meet.captions.turnOff" : "meet.captions.turnOn");
  const why = disabled ?? (captions.on ? undefined : captions.why);
  return <button type="button" className={`mc-button ${captions.on ? "on" : ""}`} aria-label={label} aria-pressed={captions.on}
    disabled={!!why || captions.busy} title={why || label} onClick={() => void captions.toggle()}>
    <ClosedCaption size={22}/>
  </button>;
}

/**
 * The band above the controls: each line with its speaker's 40px picture, the name in 500 16px and the words in
 * 400 24px white (docs/ui/meet.md, Captions). The speaker is the track's, by participant; what an agent said is marked.
 */
export function CaptionBand({ captions, names }: { captions: readonly Caption[]; names: ReadonlyMap<string, string> }) {
  const t = useT();
  if (!captions.length) return null;
  return <section className="mc-captions" aria-label={t("meet.captions.region")} aria-live="polite">
    {captions.map((caption) => {
      const name = names.get(caption.participant) ?? t("meet.captions.unknown");
      return <div key={caption.id} className="mc-caption" data-final={caption.final ? "true" : undefined}>
        <Avatar name={name} size={40}/>
        <div>
          <span className="mc-caption-name">{name}{caption.byAgent && <span className="mc-caption-ai">{t("meet.captions.ai")}</span>}</span>
          <p className="mc-caption-text" lang={caption.language}>{caption.text}</p>
        </div>
      </div>;
    })}
  </section>;
}
