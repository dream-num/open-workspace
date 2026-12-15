import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { PicturePicker } from "@open-workspace/client-core/files/FilePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { putFilePart } from "@open-workspace/client-core/storage";

export function DriveImage({ file, insert, onClose }: EditorDialogProps & { insert: (part: string, bytes: Blob) => Promise<unknown> }) {
  const t = useT();
  return <PicturePicker title={t("office.menu.insert.image.drive")} onClose={onClose} onPick={async (bytes) => {
    const part = await putFilePart(file.id, bytes);
    if (!await insert(part.name, bytes)) throw new Error(t("office.imageInsertFailed"));
    onClose();
  }} />;
}
