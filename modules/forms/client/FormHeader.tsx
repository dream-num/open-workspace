import { useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Dialog } from "@open-workspace/client-core/ui/Dialog";
import { Check, EllipsisVertical, Image, Link, PenLine, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { Menu } from "@open-workspace/client-core/ui/Menu";
import { formTemplates, isSafeHttpUrl, type FormDefinition, type FormTheme } from "@open-workspace/forms-contracts";
import { coverOf, coverWidth, headerHeight } from "@open-workspace/forms-contracts/cover";
import { artwork, imagePosition, templateName } from "./artwork";
import { useImageSource } from "./BuilderDialogs";
import { CoverPreview } from "./TemplatePreview";

export function withoutHeader(theme: FormTheme): FormTheme {
  return { ...theme, headerArtwork: null, headerImageData: null, headerPosition: null, headerImageUrl: "" };
}

export function FormArtwork({ theme, onEdit }: { theme: FormTheme; onEdit?: () => void }) {
  const t = useT();
  const src = artwork(theme);
  if (!src) return null;
  const image = <img className="fm-header-art" src={src} style={{ objectPosition: imagePosition(theme) }} alt="" referrerPolicy="no-referrer" />;
  if (!onEdit) return image;
  return (
    <button type="button" className="fm-header-edit" onClick={onEdit} aria-haspopup="dialog">
      {image}
      <span className="fm-btn fm-btn-pill"><PenLine size={16} />{t("forms.builder.changeArt")}</span>
    </button>
  );
}

export function HeaderSetting({ theme, onEdit, onRemove }: { theme: FormTheme; onEdit: () => void; onRemove: () => void }) {
  const t = useT();
  const src = artwork(theme);
  return (
    <div className="fm-col fm-header-setting">
      <strong>{t("forms.header.title")}</strong>
      <FormArtwork theme={theme} />
      <small>{theme.headerImageUrl ? t("forms.header.external") : t("forms.header.hint")}</small>
      <div className="fm-row">
        <button type="button" className="fm-btn fm-btn-pill" onClick={onEdit} aria-haspopup="dialog">
          <Image size={16} />{src ? t("forms.builder.changeArt") : t("forms.builder.chooseArt")}
        </button>
        {src && <button type="button" className="fm-btn fm-btn-ghost" onClick={onRemove}>{t("forms.builder.removeArt")}</button>}
      </div>
    </div>
  );
}

async function remotePicture(url: string) {
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (response.ok) return response.blob();
}

type HeaderForm = Pick<FormDefinition, "title" | "theme" | "sections" | "questions">;

function HeaderPreviews({ form, src, onPosition }: {
  form: HeaderForm;
  src?: string;
  onPosition: (value: FormTheme["headerPosition"]) => void;
}) {
  const t = useT();
  const { theme } = form;
  const [ratio, setRatio] = useState(0);
  const position = theme.headerPosition ?? { x: 50, y: 50 };
  const custom = theme.headerImageData && !theme.headerImageUrl;
  return (
    <>
      <div className="fm-header-previews">
        <div>
          <strong>{t("forms.header.respondent")}</strong>
          {src ? <img className="fm-header-art" src={src} alt={t("forms.header.preview")} referrerPolicy="no-referrer"
            style={{ objectPosition: imagePosition(theme) }}
            onLoad={({ currentTarget }) => setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)} />
            : <div className="fm-header-empty"><Image size={24} /></div>}
        </div>
        <div>
          <strong>{t("forms.header.thumbnail")}</strong>
          <div className="fm-header-thumbnail"><CoverPreview cover={coverOf(form)} /></div>
        </div>
      </div>
      {custom && ratio > 0 && (
        <div className="fm-row-nowrap fm-header-position">
          <div className="fm-col">
            {ratio > 3 && (
              <label className="fm-row-nowrap">{t("forms.header.left")}
                <input type="range" aria-label={t("forms.header.horizontal")} min={0} max={100} value={position.x}
                  onChange={e => onPosition({ ...position, x: e.currentTarget.valueAsNumber })} />
                {t("forms.header.right")}
              </label>
            )}
            {ratio < coverWidth / headerHeight && (
              <label className="fm-row-nowrap">{t("forms.header.top")}
                <input type="range" aria-label={t("forms.header.vertical")} min={0} max={100} value={position.y}
                  onChange={e => onPosition({ ...position, y: e.currentTarget.valueAsNumber })} />
                {t("forms.header.bottom")}
              </label>
            )}
          </div>
          <button type="button" className="fm-btn fm-btn-ghost" disabled={position.x === 50 && position.y === 50}
            onClick={() => onPosition(null)}>{t("forms.header.center")}</button>
        </div>
      )}
      <small>{theme.headerImageUrl ? t("forms.header.external") : custom ? t("forms.header.crop") : t("forms.header.hint")}</small>
    </>
  );
}

export function HeaderDialog({ form, onChange, onClose }: {
  form: HeaderForm;
  onChange: (theme: FormTheme) => void;
  onClose: () => void;
}) {
  const t = useT();
  const { theme } = form;
  const [selection, setSelection] = useState<Pick<FormTheme, "headerArtwork" | "headerImageData" | "headerPosition">>();
  const [url, setUrl] = useState<string>();
  const urlInput = useRef<HTMLInputElement>(null);
  const sources = useRef<HTMLDivElement>(null);
  const { picker, buttons, busy, failed, selectImage, clearError } = useImageSource(t("forms.header.title"), data => {
    setSelection({ headerArtwork: null, headerImageData: data, headerPosition: null });
    setUrl(undefined);
  });
  const next = selection ? { ...theme, ...selection, headerImageUrl: "" } : theme;
  const src = artwork(next);
  const invalid = Boolean(url && !isSafeHttpUrl(url));
  function openUrl() {
    if (url === undefined) {
      setUrl(next.headerImageUrl ?? "");
      clearError();
    }
    // The menu restores focus to its trigger as it closes.
    requestAnimationFrame(() => urlInput.current?.focus());
  }
  function closeUrl() {
    setUrl(undefined);
    clearError();
    sources.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
  }
  if (picker) return picker;
  return (
    <Dialog open onOpenChange={onClose} title={t("forms.header.title")} closeLabel={t("forms.action.close")}
      className="fm-builder-dialog fm-header-dialog"
      actions={<>
        {artwork(theme) && (
          <button type="button" className="fm-btn fm-btn-icon danger fm-header-remove" onClick={() => onChange(withoutHeader(theme))}
            aria-label={t("forms.builder.removeArt")} title={t("forms.builder.removeArt")}><Trash2 size={20} /></button>
        )}
        <button type="button" className="fm-btn fm-btn-ghost" onClick={onClose}>{t("forms.fields.cancel")}</button>
        <button type="button" className="fm-btn fm-btn-primary fm-btn-pill" disabled={!selection || busy || failed || Boolean(url)}
          onClick={() => onChange(next)}>{t("forms.header.apply")}</button>
      </>}>
      <div className="fm-col">
        <HeaderPreviews form={{ ...form, theme: next }} src={src}
          onPosition={headerPosition => setSelection({ ...selection, headerPosition })} />
        <div className="fm-row fm-header-sources" ref={sources}>
          {buttons}
          <Menu trigger={<EllipsisVertical size={20} />} triggerLabel={t("forms.builder.more")}
            triggerClassName="fm-btn fm-btn-icon"
            entries={[{ id: "url", icon: Link, label: t("forms.header.byUrl"), disabled: busy, onSelect: openUrl }]} />
        </div>
        {url !== undefined && (
          <form className="fm-row-nowrap fm-header-url" onSubmit={e => {
            e.preventDefault();
            if (!busy && isSafeHttpUrl(url)) void selectImage(remotePicture(url.trim()));
          }}>
            <input className="fm-input" type="url" ref={urlInput} aria-label={t("forms.builder.headerImageLabel")}
              placeholder={t("forms.builder.headerImagePlaceholder")} value={url} aria-invalid={invalid}
              disabled={busy} onChange={e => { setUrl(e.target.value); clearError(); }} />
            <button type="submit" className="fm-btn fm-btn-pill" disabled={!url || invalid || busy}>{t("forms.action.preview")}</button>
            <button type="button" className="fm-btn fm-btn-icon" disabled={busy}
              aria-label={t("forms.header.closeUrl")} title={t("forms.header.closeUrl")}
              onClick={closeUrl}><X size={18} /></button>
          </form>
        )}
        {invalid && <span role="alert">{t("forms.builder.invalidUrl")}</span>}
        {busy && <LoadingBar label={t("forms.loading")}/>}
        {failed && <span role="alert">{url ? t("forms.header.urlFailed") : t("forms.media.failed")}</span>}
        <strong>{t("forms.header.gallery")}</strong>
        <div className="fm-art-picker">
          {formTemplates.map(template => {
            const image = artwork(template.theme);
            const selected = src === image;
            return (
              <button type="button" key={template.id} title={templateName(template)} disabled={busy}
                aria-pressed={selected} onClick={() => {
                  setSelection({ headerArtwork: template.id, headerImageData: null, headerPosition: null });
                  setUrl(undefined);
                  clearError();
                }}>
                <img src={image} alt={templateName(template)} loading="lazy" />
                {selected && <span><Check size={16} /></span>}
              </button>
            );
          })}
        </div>
      </div>
    </Dialog>
  );
}
