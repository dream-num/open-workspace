import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { errorText } from "@open-workspace/client-core/shell";
import { useT } from "@open-workspace/client-core/i18n";
import type { FilePart } from "@open-workspace/core/file-parts";

export function DriveImage({ file, insert, onClose }: EditorDialogProps & { insert: (part: string) => Promise<unknown> }) {
  const t = useT();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function choose(source: string) {
    if (saving) return;
    setSaving(true);
    try {
      const part = await callCapability<FilePart>("drive.file.part.fromimage", { id: file.id, source });
      if (!await insert(part.name)) throw new Error(t("office.imageInsertFailed"));
      onClose();
    } catch (error) { setError(errorText(error)); setSaving(false); }
  }
  return <>{error && <p role="alert">{error}</p>}<FilePicker title={t("office.menu.insert.image.drive")} action={t("workspace.picker.select")} kinds={["upload", "image"]} mediaTypes={["image/*"]}
    onClose={onClose} onPick={({ files: [source] }) => { void choose(source.id); }}/></>;
}
