import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { BlurOn, Check, ImagePlus, Undo2, VideoOff, X } from "@open-workspace/client-core/ui/icons";
import { colors, places, readBackground, type Background, type Backgrounds, type Photo } from "./call/background";
import { type MediaPreferencesState, videoFilterOf } from "./call/enhancement";
import { VideoEnhancementControls } from "./MediaEnhancements";
import "./backgrounds.css";

// Eagerly resolve only the URLs. Even the smallest thumbnail must stay out of the room's script.
const images = import.meta.glob<string>("./backgrounds/meet-*.webp", { eager: true, query: "?url&no-inline", import: "default" });
const photo = (name: Photo, thumbnail = false) => images[`./backgrounds/meet-${name}${thumbnail ? "-thumb" : ""}.webp`];

export function useEffects(backgrounds: Backgrounds, busy = false, refresh?: () => Promise<void>) {
  const state = useSyncExternalStore(backgrounds.subscribe, backgrounds.state, backgrounds.state);
  const [revision, setRevision] = useState(0);
  function select(mode: Background, image?: HTMLImageElement) {
    if (busy) return;
    const before = backgrounds.state();
    backgrounds.select(mode, image);
    // Changing the fill keeps both the segmenter and the published track alive.
    if ((mode === "off") !== (before.mode === "off") || before.status === "failed") {
      setRevision(value => value + 1);
      void refresh?.();
    }
  }
  return { ...state, select, busy, revision };
}
type Effects = ReturnType<typeof useEffects>;

export function BackgroundPreview({ track, mirror, filter }: { track?: MediaStreamTrack; mirror: boolean; filter?: string }) {
  const t = useT();
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!track || !video) return;
    video.srcObject = new MediaStream([track]);
    return () => { video.srcObject = null; };
  }, [track]);
  return track ? <video autoPlay playsInline muted ref={ref} style={{ filter, transform: mirror ? "scaleX(-1)" : undefined }}/>
    : <span><VideoOff size={24}/>{t("meet.green.cameraOff")}</span>;
}

export function BackgroundStatus({ effects }: { effects: Effects }) {
  const t = useT();
  if (effects.mode === "off" || effects.status === "idle" || effects.status === "ready") return null;
  if (effects.status !== "failed" && effects.status !== "reduced") return <LoadingBar label={t(`meet.effects.${effects.status}`)}/>;
  return <div className="mefx-status" role="status">
    {t(`meet.effects.${effects.status}`)}
    {effects.status === "failed" && <button type="button" disabled={effects.busy} onClick={() => effects.select(effects.mode)}>{t("meet.effects.retry")}</button>}
  </div>;
}

export function BackgroundPanel({ effects, track, mirror, onClose, prefs, onChange }: {
  effects: Effects; track?: MediaStreamTrack; mirror: boolean; onClose(): void;
  prefs: MediaPreferencesState; onChange(patch: Partial<MediaPreferencesState>): void;
}) {
  const t = useT();
  const [appearance, setAppearance] = useState(false);
  const [error, setError] = useState<"invalid" | "missing">();
  const [reading, setReading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const latest = useRef(effects);
  latest.current = effects;
  useEffect(() => {
    const before = document.activeElement;
    close.current?.focus();
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus(); };
  }, []);
  async function choose(source: File | Photo) {
    setError(undefined);
    setReading(true);
    try {
      if (typeof source === "string") {
        const image = document.createElement("img");
        image.src = photo(source);
        await image.decode();
        if (input.current) latest.current.select(source, image);
      } else {
        const image = await readBackground(source);
        if (input.current) latest.current.select("custom", image);
      }
    } catch { setError(typeof source === "string" ? "missing" : "invalid"); }
    finally { setReading(false); }
  }
  function tile(mode: Background, icon?: ReactNode, place?: Photo) {
    const selected = effects.mode === mode;
    const label = t(`meet.effects.${mode}`);
    const color = mode in colors ? colors[mode as keyof typeof colors] : undefined;
    return <button type="button" key={mode} aria-label={label} title={label} disabled={reading || effects.busy}
      aria-pressed={selected} onClick={() => {
        setError(undefined);
        if (place) { if (!selected) void choose(place); }
        else effects.select(mode);
      }}
      style={color ? { background: `linear-gradient(to top right, ${color.join(",")})` } : undefined}>
      {icon}
      {selected && <span className="mefx-mark"><Check size={16}/></span>}
    </button>;
  }
  return <aside className="mc-panel mefx" data-effect-status={effects.status} aria-label={t("meet.panel.effects")}
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <header><h2>{t("meet.panel.effects")}</h2>
      <button ref={close} type="button" aria-label={t("meet.close")} onClick={onClose}><X size={24}/></button>
    </header>
    <div className="mefx-view">
      <BackgroundPreview track={track} mirror={mirror} filter={videoFilterOf(prefs.appearanceTouchUp, prefs.lightingAdjustment)}/>
    </div>
    {reading ? <LoadingBar label={t("meet.effects.image")}/>
      : (track || effects.status === "failed") && <BackgroundStatus effects={effects}/>}
    <div className="mefx-tabs">
      <button type="button" aria-pressed={!appearance} onClick={() => setAppearance(false)}>{t("meet.effects.backgrounds")}</button>
      <button type="button" aria-pressed={appearance} onClick={() => setAppearance(true)}>{t("meet.effects.appearance")}</button>
    </div>
    <div className="mefx-list">
      {appearance ? <section>
        <h3>{t("meet.effects.previewOnly")}</h3>
        <VideoEnhancementControls prefs={prefs} onChange={onChange}/>
      </section> : <>
        <section>
          <h3>{t("meet.effects.personal")}</h3>
          <div className="mefx-grid">
            {tile("off", <Undo2 size={24}/>)}
            {tile("soft", <BlurOn size={20}/>)}
            {tile("blur", <BlurOn size={24}/>)}
            <button type="button" title={t("meet.effects.upload")} aria-label={t("meet.effects.upload")}
              disabled={reading || effects.busy} onClick={() => input.current?.click()}><ImagePlus size={24}/></button>
            {effects.image && tile("custom", <img src={effects.image.src} alt=""/>)}
          </div>
          <input ref={input} type="file" hidden aria-label={t("meet.effects.upload")} accept="image/jpeg,image/png,image/webp"
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void choose(file);
            }}/>
          {error && <p role="alert">{t(`meet.effects.${error}`)}</p>}
          <p>{t("meet.effects.private")}</p>
        </section>
        {Object.entries(places).map(([group, scenes]) => <section key={group}>
          <h3>{t(`meet.effects.${group}`)}</h3>
          <div className="mefx-grid mefx-photos">{scenes.map(mode =>
            tile(mode, <img src={photo(mode, true)} alt="" loading="lazy" decoding="async"/>, mode))}</div>
        </section>)}
        <section>
          <h3>{t("meet.effects.colors")}</h3>
          <div className="mefx-grid">{(Object.keys(colors) as (keyof typeof colors)[]).map(mode => tile(mode))}</div>
        </section>
      </>}
    </div>
  </aside>;
}
