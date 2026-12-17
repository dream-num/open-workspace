import { useState } from "react";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { Image, Paperclip, X } from "@open-workspace/client-core/ui/icons";
import type { FormAttachment, FormImage } from "@open-workspace/forms-contracts";
import { MediaDialog } from "./BuilderDialogs";
import { Attachments } from "./FormMedia";

export function ImageButton({ image, onChange }: { image?: FormImage; onChange: (image?: FormImage) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const label = image ? t("forms.builder.editMedia") : t("forms.media.insertImage");
  return (
    <div className="fm-image-actions">
      <button type="button" className="fm-btn fm-btn-icon" title={label} aria-label={label} onClick={() => setOpen(true)}>
        <Image size={20} />
      </button>
      {image && <button type="button" className="fm-btn fm-btn-icon" aria-label={t("forms.media.removeImage")}
        onClick={() => onChange()}><X size={16} /></button>}
      {open && <MediaDialog block={{ id: "", kind: "image", order: 0, ...image }} onClose={() => setOpen(false)}
        onSave={({ url, data, alt }) => { onChange({ url, data, alt }); setOpen(false); }} />}
    </div>
  );
}

export function FileField({ files = [], disabled, onChange }: {
  files?: FormAttachment[];
  disabled: boolean;
  onChange: (files: FormAttachment[]) => void;
}) {
  return (
    <div className="fm-files">
      <Attachments files={files} onRemove={disabled ? undefined : (id) => onChange(files.filter((file) => file.id !== id))} />
      {!disabled && <AttachButton files={files} onChange={onChange} />}
    </div>
  );
}

export function AttachButton({ files = [], onChange }: {
  files?: FormAttachment[];
  onChange: (files: FormAttachment[]) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const label = t("forms.media.attach");
  return (
    <>
      <button type="button" className="fm-btn fm-btn-sm fm-btn-ghost" onClick={() => setOpen(true)}>
        <Paperclip size={16} />{label}
      </button>
      {open && <FilePicker multiple protectedFiles title={label} action={t("forms.builder.insert")}
        already={files.map((file) => file.id)} uploadFolder={async () => null} onClose={() => setOpen(false)}
        onPick={({ files: picked }) => {
          onChange([...files, ...picked.map(({ id, name }) => ({ id, name }))]);
          setOpen(false);
        }} />}
    </>
  );
}
