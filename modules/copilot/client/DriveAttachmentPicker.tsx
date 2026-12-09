import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { isContainer, isTrashed, type WorkspaceFile } from "@open-workspace/client-core/model";
import { Modal } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import { UserText } from "@open-workspace/client-core/text";
import { Lock, Search, X } from "@open-workspace/client-core/ui/icons";
import { AttachmentIcon, attachmentMeta, MAX_COPILOT_ATTACHMENTS } from "./AttachmentCards";

export interface DriveAttachmentPickerProps {
  existingIds: ReadonlySet<string>;
  maxTotal?: number;
  onAdd: (files: WorkspaceFile[]) => void;
  onClose: () => void;
}

/** GWS-style modal for selecting non-trashed, non-protected Drive files to attach to a Copilot prompt. */
export function DriveAttachmentPicker({ existingIds, maxTotal = MAX_COPILOT_ATTACHMENTS, onAdd, onClose }: DriveAttachmentPickerProps) {
  const t = useT();
  const titleId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>([]);

  const load = useCallback(() => {
    let live = true;
    setError(false);
    setFiles(undefined);
    void listFiles().then(
      (all) => {
        if (!live) return;
        const usable = all
          .filter((file) => !isContainer(file.kind) && !isTrashed(all, file))
          .sort((left, right) => right.modifiedAt - left.modifiedAt);
        setFiles(usable);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => { live = false; };
  }, []);

  useEffect(() => load(), [load]);

  const remaining = Math.max(0, maxTotal - existingIds.size);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const filtered = useMemo(() => {
    if (!files) return undefined;
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return files;
    return files.filter((file) => file.name.toLocaleLowerCase().includes(needle));
  }, [files, query]);

  const toggle = (file: WorkspaceFile) => {
    if (file.protected || existingIds.has(file.id)) return;
    setPicked((current) => {
      if (current.includes(file.id)) return current.filter((id) => id !== file.id);
      if (current.length >= remaining) return current;
      return [...current, file.id];
    });
  };

  const confirm = () => {
    if (!files || !picked.length) return;
    const byId = new Map(files.map((file) => [file.id, file]));
    const selected = picked.map((id) => byId.get(id)).filter((file): file is WorkspaceFile => Boolean(file));
    if (selected.length) onAdd(selected);
    onClose();
  };

  return <Modal labelledBy={titleId} className="cp-drive-picker" focus={searchRef} onClose={onClose}>
    <header className="cp-drive-picker-head">
      <h2 id={titleId}>{t("copilot.attachments.drivePickerTitle")}</h2>
      <button type="button" className="cp-icon" aria-label={t("copilot.close")} title={t("copilot.close")} onClick={onClose}>
        <X size={20} aria-hidden/>
      </button>
    </header>
    <div className="cp-drive-picker-search">
      <Search size={18} aria-hidden/>
      <input
        ref={searchRef}
        type="search"
        value={query}
        placeholder={t("copilot.attachments.driveSearch")}
        aria-label={t("copilot.attachments.driveSearch")}
        onChange={(event) => setQuery(event.target.value)}
      />
    </div>
    <div className="cp-drive-picker-list" role="group" aria-label={t("copilot.attachments.drivePickerTitle")}>
      {error && <p className="cp-drive-picker-status" role="alert">
        {t("copilot.attachments.driveLoadFailed")}{" "}
        <button type="button" className="cp-link" onClick={load}>{t("workspace.tryAgain")}</button>
      </p>}
      {!error && !filtered && <p className="cp-drive-picker-status" role="status">{t("copilot.loading")}</p>}
      {!error && filtered && filtered.length === 0 && <p className="cp-drive-picker-status" role="status">{t("copilot.attachments.driveEmpty")}</p>}
      {filtered?.map((file) => {
        const already = existingIds.has(file.id);
        const locked = Boolean(file.protected);
        const checked = already || pickedSet.has(file.id);
        const disabled = locked || already || (!checked && picked.length >= remaining);
        return <label
          key={file.id}
          className={`cp-drive-picker-row${disabled ? " is-disabled" : ""}${checked ? " is-selected" : ""}`}
          title={locked ? t("copilot.attachments.protectedReason") : file.name}
        >
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={() => toggle(file)}
          />
          <span className="cp-drive-picker-icon">
            <AttachmentIcon file={file} size={20}/>
          </span>
          <span className="cp-drive-picker-info">
            <span className="cp-drive-picker-name"><UserText>{file.name}</UserText></span>
            <span className="cp-drive-picker-meta">
              {locked
                ? <span className="cp-drive-picker-protected"><Lock size={12} aria-hidden/>{t("copilot.attachments.protectedReason")}</span>
                : attachmentMeta(file, t("copilot.attachments.file"))}
            </span>
          </span>
          {already && <span className="cp-drive-picker-badge">{t("copilot.attachments.alreadyAttached")}</span>}
        </label>;
      })}
    </div>
    <footer className="cp-drive-picker-footer">
      <span className="cp-drive-picker-count">
        {remaining === 0
          ? t("copilot.attachments.limitReached", { max: maxTotal })
          : t("copilot.attachments.pickerCount", { selected: picked.length, remaining })}
      </span>
      <div className="cp-drive-picker-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("copilot.attachments.cancel")}</button>
        <button type="button" className="primary" disabled={picked.length === 0} onClick={confirm}>
          {picked.length > 0 ? t("copilot.attachments.addCount", { count: picked.length }) : t("copilot.attachments.add")}
        </button>
      </div>
    </footer>
  </Modal>;
}
