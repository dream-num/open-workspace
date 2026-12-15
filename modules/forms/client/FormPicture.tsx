import { API } from "@open-workspace/core/api";
import { useT } from "@open-workspace/client-core/i18n";
import { PicturePicker } from "@open-workspace/client-core/files/FilePicker";
import { putFilePart } from "@open-workspace/client-core/storage";

export function FormPicture({ fileId, header, onUrl, onSelect, onClose }: {
  fileId: string;
  header?: boolean;
  onUrl?(): void;
  onSelect(name: string): void;
  onClose(): void;
}) {
  const t = useT();
  const alternate = onUrl ? { label: t("forms.builder.imageUrl"), run: onUrl } : undefined;
  return <PicturePicker alternate={alternate} ratio={header ? 4 : undefined} onClose={onClose} onPick={async bytes => {
    const part = await putFilePart(fileId, bytes);
    onSelect(part.name);
    onClose();
  }} />;
}

export function pictureUrl(form: string, name: string, token?: string) {
  const path = token ? "public/" + encodeURIComponent(token) : encodeURIComponent(form);
  return `${API}/forms/${path}/pictures/${encodeURIComponent(name)}`;
}
