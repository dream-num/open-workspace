import { useEffect, useId, useState } from "react";
import type { PictureEditorProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { readPicture } from "@open-workspace/client-core/pictures";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { largest, partDocument } from "@open-workspace/media-contracts/image";
import { ImageEditor } from "./ImageEditor";
import { decoded, exported, importImage, pictureBlob } from "./render";
import { ImageStore } from "./store";

export default function PictureEditor({ file, ratio, onApply, onClose }: PictureEditorProps) {
  const title = useId();
  const t = useT();
  const [session, setSession] = useState<{ store: ImageStore; source: Blob }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const store = new ImageStore();
    async function open() {
      const bytes = await readPicture(file);
      if (!bytes) throw new Error(t("images.unreadable"));
      const picture = await importImage(bytes);
      const source = pictureBlob(picture);
      const bitmap = await decoded(source);
      if (store.closed) return bitmap.close();
      // Only the in-memory frame changes. This document is never persisted as a Drive file.
      const doc = partDocument(picture.type, picture.size, file.id);
      if (ratio) doc.transform.frame = largest(picture.size, 0, ratio);
      store.document = doc;
      store.picture = bitmap;
      store.mode = "transform";
      setSession({ store, source });
    }
    void open().catch(() => { if (!store.closed) setError(t("images.unreadable")); });
    return () => store.close();
  }, [file, ratio]);

  async function apply() {
    if (!session || busy) return;
    const { store, source } = session;
    if (!store.document || !store.picture) return;
    setBusy(true);
    setError("");
    try {
      const bytes = await exported(store.document, store.picture, source.type === "image/jpeg" ? "image/jpeg" : "image/png", source);
      if (!bytes) throw new Error(t("images.unreadable"));
      if (!store.closed) await onApply(bytes);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return <Modal className="mi-picker" labelledBy={title} onClose={() => { if (!busy) onClose(); }}>
    <div className="mi-picker-bar">
      <button type="button" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
      <span id={title}>{file.name}</span>
      <span role="status">{busy || (!error && !session) ? t("workspace.picker.loading") : t("workspace.picture.copy")}</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {session && <div className="mi-picker-body" inert={busy}>
      <ImageEditor store={session.store} name={file.name} initialRatio={ratio} done={() => void apply()} />
    </div>}
  </Modal>;
}
