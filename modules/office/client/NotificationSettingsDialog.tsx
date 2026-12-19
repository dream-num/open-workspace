import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { FileNotificationDialog } from "@open-workspace/client-core/files/FileNotificationDialog";

/**
 * Tools › Notification settings shared across all seven Office editors: configures per-file comment and edit
 * notification levels aligned with Google Docs.
 */
export function NotificationSettingsDialog({ file, onClose }: EditorDialogProps) {
  return <FileNotificationDialog fileId={file.id} onClose={onClose}/>;
}
