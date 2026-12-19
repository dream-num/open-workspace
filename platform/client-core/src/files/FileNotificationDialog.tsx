import { useEffect, useState, type FormEvent } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import {
  DEFAULT_RESOURCE_SUBSCRIPTION,
  type CommentNotificationLevel,
  type EditNotificationLevel,
  type ResourceNotificationSubscription,
} from "@open-workspace/core/notification";
import { LoadingBar } from "../ui/LoadingBar";
import { callCapability } from "../capabilities.ts";
import { Dialog } from "../home/dialogs.tsx";
import { useT } from "../i18n/index.ts";
import "./file-notifications.css";

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface FileNotificationDialogProps {
  /** Identifier of the Drive file whose comment and edit notification levels are configured. */
  fileId: string;
  onClose: () => void;
  /** Called after saving so callers (such as Drive or Notifications settings) can refresh or show a notice. */
  onSaved?: (subscription: ResourceNotificationSubscription) => void;
}

/**
 * Per-file Notification settings dialog shared by all seven Office editors and Drive, aligned with Google Docs:
 * Comments (All comments / Comments for you / None) and Edits (Added or removed content / None).
 */
export function FileNotificationDialog({ fileId, onClose, onSaved }: FileNotificationDialogProps) {
  const t = useT();
  const [comments, setComments] = useState<CommentNotificationLevel>(DEFAULT_RESOURCE_SUBSCRIPTION.comments);
  const [edits, setEdits] = useState<EditNotificationLevel>(DEFAULT_RESOURCE_SUBSCRIPTION.edits);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void callCapability<ResourceNotificationSubscription>("notifications.subscription.get", {
      resourceType: FILE_RESOURCE_TYPE,
      resourceId: fileId,
    }).then(
      (sub) => {
        if (!active) return;
        if (sub?.comments) setComments(sub.comments);
        if (sub?.edits) setEdits(sub.edits);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!active) return;
        setError(messageOf(cause));
        setLoading(false);
      },
    );
    return () => { active = false; };
  }, [fileId]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || loading) return;
    setSaving(true);
    setError("");
    try {
      const saved = await callCapability<ResourceNotificationSubscription>("notifications.subscription.set", {
        resourceType: FILE_RESOURCE_TYPE,
        resourceId: fileId,
        comments,
        edits,
      });
      onSaved?.(saved);
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  return <Dialog className="ow-file-notif" title={t("workspace.fileNotifications.title")} onClose={() => { if (!saving) onClose(); }}>
    <form className="ow-file-notif-form" onSubmit={save}>
      {loading && <LoadingBar/>}
      <div className="ow-file-notif-group" role="radiogroup" aria-labelledby={`file-notif-comments-label-${fileId}`}>
        <h3 id={`file-notif-comments-label-${fileId}`}>{t("workspace.fileNotifications.comments")}</h3>
        {(["all", "yours", "none"] as const).map((level) => (
          <label key={level} className="ow-file-notif-option">
            <input
              type="radio"
              name={`file-notif-comments-${fileId}`}
              value={level}
              checked={comments === level}
              disabled={loading || saving}
              onChange={() => setComments(level)}
            />
            <span className="ow-file-notif-option-text">
              <strong>{t(`workspace.fileNotifications.comments.${level}`)}</strong>
              <small>{t(`workspace.fileNotifications.comments.${level}.hint`)}</small>
            </span>
          </label>
        ))}
      </div>

      <div className="ow-file-notif-group" role="radiogroup" aria-labelledby={`file-notif-edits-label-${fileId}`}>
        <h3 id={`file-notif-edits-label-${fileId}`}>{t("workspace.fileNotifications.edits")}</h3>
        {(["all", "none"] as const).map((level) => (
          <label key={level} className="ow-file-notif-option">
            <input
              type="radio"
              name={`file-notif-edits-${fileId}`}
              value={level}
              checked={edits === level}
              disabled={loading || saving}
              onChange={() => setEdits(level)}
            />
            <span className="ow-file-notif-option-text">
              <strong>{t(`workspace.fileNotifications.edits.${level}`)}</strong>
              <small>{t(`workspace.fileNotifications.edits.${level}.hint`)}</small>
            </span>
          </label>
        ))}
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      <div className="ow-file-notif-footer">
        <a className="ow-file-notif-link" href="#/notifications/settings" onClick={onClose}>
          {t("workspace.fileNotifications.globalSettings")}
        </a>
        <div className="ow-file-notif-actions">
          <button type="button" className="text-button" disabled={saving} onClick={onClose}>
            {t("workspace.cancel")}
          </button>
          <button type="submit" className="primary" disabled={loading || saving}>
            {t("workspace.fileNotifications.ok")}
          </button>
        </div>
      </div>
    </form>
  </Dialog>;
}
