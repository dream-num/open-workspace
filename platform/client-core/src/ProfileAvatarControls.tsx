import { lazy, Suspense, useId, useRef, useState } from "react";
import { accountCapabilities, type AvatarView } from "@open-workspace/core/accounts";
import { memberPortraitUrl, portraitCollections, type MemberPortraitId, type PortraitCollection } from "@open-workspace/core/member-portraits";
import { kindById } from "./apps";
import { refreshSession } from "./account";
import { AVATAR_ACCEPT, cropAndEncodeAvatar } from "./avatar";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { forgetCards } from "./people/directory";
import { refreshSelfIdentity } from "./self-identity";
import { errorText } from "./shell";
import "./profile-avatar.css";

interface Props {
  picture?: string;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onChanged: (avatar: AvatarView) => void;
}

const PicturePicker = lazy(async () => ({ default: (await import("./files/FilePicker")).PicturePicker }));

const collections: PortraitCollection[] = ["team", "office", "tech"];

export function ProfileAvatarControls({ picture, disabled, onBusyChange, onChanged }: Props) {
  const t = useT();
  const galleryId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState(false);
  const [collection, setCollection] = useState<PortraitCollection>(() =>
    collections.find(key => portraitCollections[key].some(id => memberPortraitUrl(id) === picture)) ?? "team");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState("");

  async function choose(choice: MemberPortraitId | File | null) {
    if (busy || disabled) return;
    setBusy(true);
    onBusyChange(true);
    setSaved(false);
    setFailure("");
    try {
      const updated = choice === null
        ? await callCapability<AvatarView>(accountCapabilities.removeAvatar.id, {})
        : await callCapability<AvatarView>(accountCapabilities.setAvatar.id,
          typeof choice === "number" ? { portraitId: choice } : await cropAndEncodeAvatar(choice));
      onChanged(updated);
      forgetCards();
      refreshSelfIdentity();
      await refreshSession();
      setSaved(true);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  }

  return <div className="profile-avatar-controls">
    <div className="profile-avatar-actions">
      <button type="button" ref={toggle} aria-expanded={open} aria-controls={galleryId} disabled={disabled || busy}
        onClick={() => { setOpen(!open); setSaved(false); }}>{t("workspace.profile.choosePortrait")}</button>
      <button type="button" disabled={disabled || busy} onClick={() => fileInput.current?.click()}>{t("workspace.profile.uploadPhoto")}</button>
      {kindById("image")?.PictureEditor && <button type="button" disabled={disabled || busy} onClick={() => setPicking(true)}>{t("workspace.profile.fromDrive")}</button>}
      <input ref={fileInput} type="file" hidden accept={AVATAR_ACCEPT} aria-label={t("workspace.profile.uploadPhoto")}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void choose(file); }}/>
      {picture && <button type="button" disabled={disabled || busy} onClick={() => void choose(null)}>{t("workspace.profile.organizationDefault")}</button>}
    </div>
    {picking && <Suspense fallback={null}><PicturePicker ratio={1} onClose={() => setPicking(false)} onPick={async bytes => {
      await choose(new File([bytes], "avatar", { type: bytes.type }));
      setPicking(false);
    }} /></Suspense>}
    {open && <div id={galleryId}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); toggle.current?.focus(); } }}>
      <div className="profile-avatar-collections">{collections.map(key =>
        <button key={key} type="button" aria-pressed={collection === key} onClick={() => setCollection(key)}>
          {t(`workspace.profile.collection.${key}`, { count: portraitCollections[key].length })}
        </button>)}</div>
      <div role="group" className="profile-avatar-gallery" aria-label={t("workspace.profile.choosePortrait")}>
        {portraitCollections[collection].map((id, index) => {
          const label = collection === "team" ? t(`workspace.profile.portrait.${id}`)
            : t(`workspace.profile.fluent.${collection}`, { number: index + 1 });
          return <button key={id} type="button" disabled={disabled || busy} aria-pressed={picture === memberPortraitUrl(id)}
            aria-label={label} title={label} onClick={() => void choose(id)}>
            <img src={memberPortraitUrl(id)} alt="" width={44} height={44}/>
          </button>;
        })}
      </div>
    </div>}
    {failure && <span role="alert">{t(failure)}</span>}
    {(busy || saved) && <span role="status">{t(busy ? "workspace.profile.saving" : "workspace.profile.saved")}</span>}
  </div>;
}
