import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { applyBrand, useBrand, type Brand, type BrandLink } from "@open-workspace/client-core/brand";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { DEFAULT_SOUND_PACK, normalizeSoundPack, playWorkspaceSound, SOUND_PACKS, type SoundPackId } from "@open-workspace/client-core/sound";
import { UserText } from "@open-workspace/client-core/text";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import "./brand.css";

/*
 * Admin › Account › Brand (U4; EXT-02, EXT-10): where an organization's administrators make the workspace their own
 * without code. Its name, logo and mark, one color, a font, the shape of corners and the links it adds to the apps
 * launcher are settings of the organization (platform/server-core/src/config/brand.ts), changed here together, from
 * the versions they were read at. The page wears the changes while they are edited, so the preview is the interface
 * itself, and images are saved as soon as they are selected. A color is measured by the server as it is typed: one that text cannot be
 * read in is shown with its contrast and the nearest shade that can be read, and cannot be saved.
 *
 * Google's console has this under Account › Account settings › Personalization, with a logo alone
 * (docs/ui/admin.md, "Brand").
 */

const overrides = ["favicon", "signInLogo", "signInLogoDark", "logo", "logoDark", "mark", "markDark"] as const;
type PictureSlot = "sharedLogo" | "sharedLogoDark" | (typeof overrides)[number];
type Part = "name" | "productName" | PictureSlot | "color" | "font" | "shape" | "sound" | "navigation";
interface PartState { value: unknown; source: ConfigLayer; own: unknown; version: number }
interface ServerBrand extends Brand { color: string | null }
interface Settings {
  brand: ServerBrand;
  parts: Record<Part, PartState>;
  limits: { imageKilobytes: number; imageWidth: number; imageHeight: number; links: number; linkLabel: number; name: number };
}
interface ColorCheck { color: string; readable: boolean; onTint: number; underWhite: number; needed: number; nearest?: string; ramp: Record<string, string> }
interface Draft { name: string; productName: string; color: string; font: string; shape: string; sound: SoundPackId; navigation: BrandLink[] }

const fonts = ["default", "system", "serif"] as const;
const shapes = ["default", "soft", "square"] as const;
const HEX = /^#[0-9a-f]{6}$/i;
const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg";
/** What an empty field shows: the default pack's own color, and how an address begins. Neither is a text to translate. */
const SAMPLE_COLOR = "#0b57d0";
const SAMPLE_ADDRESS = "https://";

const draftOf = (settings: Settings): Draft => ({
  productName: settings.brand.productName ?? "",
  name: typeof settings.parts.name.value === "string" ? settings.parts.name.value : "",
  color: typeof settings.parts.color.value === "string" ? settings.parts.color.value : "",
  font: String(settings.parts.font.value ?? "default"),
  shape: String(settings.parts.shape.value ?? "default"),
  sound: normalizeSoundPack(settings.parts.sound?.value),
  navigation: Array.isArray(settings.parts.navigation.value) ? (settings.parts.navigation.value as BrandLink[]).map((link) => ({ ...link })) : [],
});
const sameLinks = (left: BrandLink[], right: BrandLink[]) => left.length === right.length && left.every((link, index) => link.label === right[index].label && link.href === right[index].href);
const sources: Partial<Record<ConfigLayer, string>> = {
  default: "admin.source.default", file: "admin.source.file", environment: "admin.source.environment", organization: "admin.source.organization",
};

/** A file's bytes in base64, as the capability takes an image. */
async function base64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

export default function BrandPage(_props: AdminPageProps) {
  const t = useT();
  const preview = useBrand();
  const workspace = useSession()?.principal?.workspace?.id;
  const [settings, setSettings] = useState<Settings>();
  const [draft, setDraft] = useState<Draft>();
  const [failure, setFailure] = useState<string>();
  const [error, setError] = useState<{ code: string; message: string; slot?: PictureSlot }>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [check, setCheck] = useState<ColorCheck>();
  // The brand the organization has, which the page goes back to when the draft is given up or the page is left.
  const kept = useRef<ServerBrand>(undefined);

  const show = useCallback((answer: Settings) => {
    kept.current = answer.brand;
    setSettings(answer);
    setDraft(draftOf(answer));
    setError(undefined);
  }, []);
  const load = useCallback(() => {
    callCapability<Settings>("admin.brand.settings.get").then((answer) => { show(answer); setFailure(undefined); }, (refusal: unknown) =>
      setFailure(refusal instanceof CapabilityRefusal && (refusal.code === "forbidden" || refusal.code === "unauthenticated") ? t("admin.notAdministrator")
        : refusal instanceof CapabilityRefusal && refusal.code === "internal" ? t("admin.noServer") : errorText(refusal)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show]);
  useEffect(load, [load]);
  // Leaving the page takes the draft off again.
  useEffect(() => () => { if (kept.current) applyBrand(kept.current); }, []);

  // A color is measured as it is typed, a moment after the last key.
  const color = draft?.color.trim().toLowerCase() ?? "";
  useEffect(() => {
    if (!HEX.test(color)) { setCheck(undefined); return; }
    let live = true;
    const wait = window.setTimeout(() => {
      callCapability<ColorCheck>("admin.brand.color.check", { color }).then((answer) => { if (live) setCheck(answer); }, () => { if (live) setCheck(undefined); });
    }, 200);
    return () => { live = false; window.clearTimeout(wait); };
  }, [color]);
  const measured = check?.color === color ? check : undefined;
  const colorProblem = color !== "" && !HEX.test(color) ? "form" : measured && !measured.readable ? "contrast" : undefined;

  // The page wears the draft: what is typed is what is seen, in the preview and in the header above it.
  const wearing = useMemo((): Brand | undefined => settings && draft && {
    ...settings.brand, productName: draft.productName.trim() || null, name: draft.name.trim() || null, font: draft.font, shape: draft.shape, sound: draft.sound, navigation: draft.navigation.filter((link) => link.label.trim() && link.href.trim()),
    ramp: color === "" ? null : measured?.readable ? measured.ramp : color === settings.brand.color ? settings.brand.ramp : null,
  }, [settings, draft, color, measured]);
  useEffect(() => { if (wearing) applyBrand(wearing); }, [wearing]);

  if (failure) return <><h1>{t("admin.brand.title")}</h1><p className="ad-message" role="alert">{failure}</p></>;
  if (!settings || !draft) return <><h1>{t("admin.brand.title")}</h1><p className="ad-message" role="status">{t("admin.loading")}</p></>;
  const { parts, limits } = settings;

  // What Save would change: a text left empty goes back to what the organization inherits.
  const changes: Partial<Record<Part, { value?: unknown; expectedVersion: number }>> = {};
  const wanted = { productName: draft.productName.trim() || null, name: draft.name.trim() || null, color: color || null };
  for (const part of ["name", "productName", "color"] as const) {
    if (wanted[part] === (parts[part].value ?? null)) continue;
    if (wanted[part] === null && parts[part].own === null) continue;
    changes[part] = { value: wanted[part], expectedVersion: parts[part].version };
  }
  for (const part of ["font", "shape"] as const) {
    if (draft[part] !== String(parts[part].value ?? "default")) changes[part] = { value: draft[part], expectedVersion: parts[part].version };
  }
  if (parts.sound && draft.sound !== String(parts.sound.value ?? DEFAULT_SOUND_PACK)) {
    changes.sound = { value: draft.sound, expectedVersion: parts.sound.version };
  }
  const links = draft.navigation.map((link) => ({ label: link.label.trim(), href: link.href.trim() }));
  const incomplete = links.some((link) => !link.label || !link.href);
  if (!sameLinks(links, (parts.navigation.value as BrandLink[] | null) ?? [])) changes.navigation = { value: links, expectedVersion: parts.navigation.version };
  const changed = Object.keys(changes).length > 0;
  const blocked = busy || !changed || incomplete || colorProblem !== undefined || (changes.color?.value != null && !measured?.readable);

  const refuse = (refusal: unknown) => setError(refusal instanceof CapabilityRefusal ? { code: refusal.code, message: refusal.message } : { code: "internal", message: errorText(refusal) });
  async function run(work: () => Promise<Settings>) {
    setBusy(true); setError(undefined); setSaved(false);
    try { show(await work()); setSaved(true); } catch (refusal) { refuse(refusal); } finally { setBusy(false); }
  }
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!blocked) void run(() => callCapability<Settings>("admin.brand.update", { changes, expectedWorkspace: workspace }));
  };
  // A picture is its own change, made as soon as it is chosen: the rest of the draft stays as it is typed.
  async function picture(slot: PictureSlot, file: File | undefined) {
    if (!file) return;
    const typed = draft;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const answer = await callCapability<Settings>("admin.brand.image.set", { slot, content: await base64(file), expectedVersion: parts[slot].version, expectedWorkspace: workspace });
      kept.current = answer.brand;
      setSettings(answer);
      setDraft(typed);
    } catch (refusal) {
      if (refusal instanceof CapabilityRefusal && refusal.code === "invalid_input") setError({ code: "image", message: "", slot });
      else refuse(refusal);
    } finally { setBusy(false); }
  }
  async function removePicture(slot: PictureSlot) {
    const typed = draft;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const answer = await callCapability<Settings>("admin.brand.update", { changes: { [slot]: { expectedVersion: parts[slot].version } }, expectedWorkspace: workspace });
      kept.current = answer.brand;
      setSettings(answer);
      setDraft(typed);
    } catch (refusal) { refuse(refusal); } finally { setBusy(false); }
  }
  const edit = (change: Partial<Draft>) => { setDraft({ ...draft, ...change }); setSaved(false); };
  const editLink = (index: number, change: Partial<BrandLink>) => edit({ navigation: draft.navigation.map((link, at) => at === index ? { ...link, ...change } : link) });
  const source = (part: Part) => <p className="ad-hint">{t(sources[parts[part].source] ?? "admin.source.default")}</p>;
  const shownName = draft.name.trim();
  const logo = preview?.logo?.url;

  const overrideCount = overrides.filter(slot => settings.brand[slot]).length;
  const sharedFallback = settings.brand.sharedLogo || settings.brand.sharedLogoDark ? "admin.brand.otherTheme" : "admin.brand.builtIn";
  const pictureRow = (slot: PictureSlot, fallback: string, url = settings.brand[slot]?.url) => <section key={slot} className="ad-setting" aria-labelledby={`brand-${slot}`}>
    <div className="ad-setting-head">
      <h3 id={`brand-${slot}`}>{t(`admin.brand.${slot}`)}</h3>
      <p>{t(`admin.brand.${slot}Hint`)}</p>
    </div>
    <div className="ad-setting-body">
      <div className="ad-brand-upload">
        {url ? <img className={`ad-brand-picture ${slot}`} src={url} alt={t(`admin.brand.${slot}Current`)}/> : <div className="ad-value">{t(fallback)}</div>}
        <div className="ad-actions">
          <label className="ad-button ad-brand-file">{t(url ? "admin.brand.replace" : "admin.brand.upload")}
            <input type="file" accept={IMAGE_TYPES} disabled={busy} aria-label={t(`admin.brand.${slot}File`)}
              onChange={(event: ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; event.target.value = ""; void picture(slot, file); }}/>
          </label>
          {parts[slot].own !== null && <button type="button" className="ad-button" disabled={busy} aria-label={t(`admin.brand.${slot}Remove`)}
            onClick={() => void removePicture(slot)}>{t("admin.brand.remove")}</button>}
        </div>
      </div>
      {error?.slot === slot && <p className="ad-error" role="alert">{t("admin.brand.invalidImage")}</p>}
    </div>
  </section>;

  return <form className="ad-brand" onSubmit={save}>
    <h1>{t("admin.brand.title")}</h1>
    <p className="ad-lead">{t("admin.brand.lead")}</p>

    <section className="ad-brand-preview" aria-label={t("admin.brand.preview")}>
      <div className="ad-brand-preview-bar">
        <span className="ad-brand-preview-product"><UserText>{draft.productName.trim() || t("admin.brand.sampleProduct")}</UserText></span>
        <span className="ad-brand-preview-mark">
          {logo ? <img src={logo} alt=""/> : shownName ? <UserText>{shownName}</UserText> : null}
          <span className="ad-brand-preview-account" aria-hidden/>
        </span>
      </div>
      <div className="ad-brand-preview-body">
        <span className="ad-brand-sample filled">{t("admin.brand.sampleButton")}</span>
        <span className="ad-brand-sample tonal">{t("admin.brand.sampleSelected")}</span>
        <span className="ad-brand-sample outlined">{t("admin.brand.sampleField")}</span>
        <span className="ad-brand-sample link">{t("admin.brand.sampleLink")}</span>
      </div>
      <p className="ad-hint">{t("admin.brand.previewHint")}</p>
    </section>

    <h2>{t("admin.brand.entry")}</h2>
    <p className="ad-hint">{t(workspace === DEFAULT_WORKSPACE ? "admin.brand.public" : "admin.brand.private")}</p>
    <p className="ad-hint">{t("admin.brand.imageLimits", { kilobytes: limits.imageKilobytes, width: limits.imageWidth, height: limits.imageHeight })}</p>
    <div className="ad-settings-group">
    <section className="ad-setting" aria-labelledby="brand-product">
      <div className="ad-setting-head"><h3 id="brand-product">{t("admin.brand.productName")}</h3><p>{t("admin.brand.productHint")}</p></div>
      <div className="ad-setting-body">
        <input className="ad-input" aria-labelledby="brand-product" value={draft.productName} placeholder={t("workspace.brand.name")}
          maxLength={limits.name} dir="auto" autoComplete="off" disabled={busy} onChange={event => edit({ productName: event.target.value })}/>
        {source("productName")}
      </div>
    </section>
    {pictureRow("sharedLogo", sharedFallback)}
    {pictureRow("sharedLogoDark", sharedFallback)}
    </div>

    <details className="ad-brand-advanced">
      <summary>{t("admin.brand.advanced")}{overrideCount > 0 && <span>{t("admin.brand.overrides", { count: overrideCount })}</span>}</summary>
      <p className="ad-hint">{t("admin.brand.advancedHint")}</p>
      <div className="ad-settings-group">
        {overrides.map(slot => pictureRow(slot, "admin.brand.noOverride"))}
      </div>
    </details>

    <h2>{t("admin.brand.organization")}</h2>
    <div className="ad-settings-group">
    <section className="ad-setting" aria-labelledby="brand-name">
      <div className="ad-setting-head"><h3 id="brand-name">{t("admin.brand.name")}</h3><p>{t("admin.brand.nameHint")}</p></div>
      <div className="ad-setting-body">
        <input className="ad-input" aria-labelledby="brand-name" value={draft.name} maxLength={limits.name} dir="auto" autoComplete="off" disabled={busy}
          onChange={(event) => edit({ name: event.target.value })}/>
        {source("name")}
      </div>
    </section>
    <section className="ad-setting" aria-labelledby="brand-color">
      <div className="ad-setting-head"><h3 id="brand-color">{t("admin.brand.color")}</h3><p>{t("admin.brand.colorHint")}</p></div>
      <div className="ad-setting-body">
        <div className="ad-brand-color">
          <input type="color" aria-label={t("admin.brand.colorPick")} value={HEX.test(color) ? color : SAMPLE_COLOR} disabled={busy} onChange={(event) => edit({ color: event.target.value })}/>
          <input className="ad-input" aria-labelledby="brand-color" value={draft.color} placeholder={SAMPLE_COLOR} maxLength={7} spellCheck={false} autoComplete="off" disabled={busy}
            aria-invalid={colorProblem ? true : undefined} aria-describedby="brand-color-measure" onChange={(event) => edit({ color: event.target.value })}/>
        </div>
        <div id="brand-color-measure" role="status" className={colorProblem ? "ad-error ad-brand-measure" : "ad-hint ad-brand-measure"}>
          {colorProblem === "form" ? t("admin.brand.colorForm")
            : measured && !measured.readable ? <>
              <span>{t(measured.onTint < measured.needed ? "admin.brand.colorUnreadableOnTint" : "admin.brand.colorUnreadableUnderWhite",
                { ratio: (measured.onTint < measured.needed ? measured.onTint : measured.underWhite).toFixed(2), needed: measured.needed })}</span>
              {measured.nearest && <button type="button" className="ad-button" onClick={() => edit({ color: measured.nearest! })}>{t("admin.brand.colorUseNearest", { color: measured.nearest })}</button>}
            </>
            : measured ? t("admin.brand.colorReadable", { onTint: measured.onTint.toFixed(2), underWhite: measured.underWhite.toFixed(2), needed: measured.needed })
            : color === "" ? t("admin.brand.colorNone") : ""}
        </div>
        {source("color")}
      </div>
    </section>
    <section className="ad-setting" aria-labelledby="brand-font">
      <div className="ad-setting-head"><h3 id="brand-font">{t("admin.brand.font")}</h3><p>{t("admin.brand.fontHint")}</p></div>
      <div className="ad-setting-body">
        <SelectControl className="ad-input" aria-labelledby="brand-font" value={draft.font} disabled={busy} onChange={(event) => edit({ font: event.target.value })}>
          {fonts.map((font) => <option key={font} value={font}>{t(`admin.brand.font.${font}`)}</option>)}
        </SelectControl>
        {source("font")}
      </div>
    </section>
    <section className="ad-setting" aria-labelledby="brand-shape">
      <div className="ad-setting-head"><h3 id="brand-shape">{t("admin.brand.shape")}</h3><p>{t("admin.brand.shapeHint")}</p></div>
      <div className="ad-setting-body">
        <SelectControl className="ad-input" aria-labelledby="brand-shape" value={draft.shape} disabled={busy} onChange={(event) => edit({ shape: event.target.value })}>
          {shapes.map((shape) => <option key={shape} value={shape}>{t(`admin.brand.shape.${shape}`)}</option>)}
        </SelectControl>
        {source("shape")}
      </div>
    </section>
    {parts.sound && <section className="ad-setting" aria-labelledby="brand-sound">
      <div className="ad-setting-head"><h3 id="brand-sound">{t("admin.brand.sound")}</h3><p>{t("admin.brand.soundHint")}</p></div>
      <div className="ad-setting-body">
        <SelectControl
          className="ad-input"
          aria-labelledby="brand-sound"
          value={draft.sound}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value as SoundPackId;
            edit({ sound: next });
            playWorkspaceSound("call-join", next);
          }}
        >
          {SOUND_PACKS.map((pack) => <option key={pack} value={pack}>{t(`admin.brand.sound.${pack}`)}</option>)}
        </SelectControl>
        <div className="ad-actions ad-brand-sound-preview" role="group" aria-label={t("admin.brand.soundPreview")}>
          <button type="button" className="ad-button" onClick={() => playWorkspaceSound("call-ring", draft.sound)}>{t("admin.brand.soundPreviewRing")}</button>
          <button type="button" className="ad-button" onClick={() => playWorkspaceSound("call-join", draft.sound)}>{t("admin.brand.soundPreviewJoin")}</button>
          <button type="button" className="ad-button" onClick={() => playWorkspaceSound("voice-start", draft.sound)}>{t("admin.brand.soundPreviewVoice")}</button>
        </div>
        {source("sound")}
      </div>
    </section>}
    <section className="ad-setting" aria-labelledby="brand-navigation">
      <div className="ad-setting-head"><h3 id="brand-navigation">{t("admin.brand.navigation")}</h3><p>{t("admin.brand.navigationHint", { count: limits.links })}</p></div>
      <div className="ad-setting-body" role="group" aria-labelledby="brand-navigation">
        {draft.navigation.length === 0 && <div className="ad-value">{t("admin.none")}</div>}
        {draft.navigation.map((link, index) => <div key={index} className="ad-brand-link">
          <input className="ad-input" aria-label={t("admin.brand.linkLabel", { number: index + 1 })} placeholder={t("admin.brand.linkLabelHint")} value={link.label} maxLength={limits.linkLabel}
            dir="auto" autoComplete="off" disabled={busy} onChange={(event) => editLink(index, { label: event.target.value })}/>
          <input className="ad-input" aria-label={t("admin.brand.linkAddress", { number: index + 1 })} placeholder={SAMPLE_ADDRESS} value={link.href} spellCheck={false} autoComplete="off" disabled={busy}
            onChange={(event) => editLink(index, { href: event.target.value })}/>
          <button type="button" className="ad-button" disabled={busy} aria-label={t("admin.brand.linkRemove", { number: index + 1 })}
            onClick={() => edit({ navigation: draft.navigation.filter((_, at) => at !== index) })}>{t("admin.brand.remove")}</button>
        </div>)}
        <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy || draft.navigation.length >= limits.links}
            onClick={() => edit({ navigation: [...draft.navigation, { label: "", href: "" }] })}>{t("admin.brand.linkAdd")}</button>
        </div>
        {source("navigation")}
      </div>
    </section>
    </div>

    {error && !error.slot && <div className="ad-error ad-brand-result" role="alert">
      {error.code === "conflict" ? t("admin.conflict") : error.message}
      {error.code === "conflict" && <button type="button" className="ad-button" onClick={load}>{t("admin.reload")}</button>}
    </div>}
    {saved && !changed && !error && <p className="ad-hint ad-brand-result" role="status">{t("admin.brand.saved")}</p>}
    <div className="ad-actions ad-brand-save">
      <button type="button" className="ad-button" disabled={busy || !changed} onClick={() => { setDraft(draftOf(settings)); setError(undefined); }}>{t("admin.brand.discard")}</button>
      <button type="submit" className="ad-button primary" disabled={blocked}>{t("admin.save")}</button>
    </div>
  </form>;
}
