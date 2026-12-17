import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useProjectIdentity, type EditorGoalSlotProps } from "@open-workspace/client-core/project-identity";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  PROJECT_CAPABILITIES,
  type GoalReportArtifact,
} from "@open-workspace/core/projects";
import { FILE_RESOURCE } from "@open-workspace/core/surface";

/*
 * Project context & "Attached Decision Chain" Drawer (ADR 0117).
 *
 * Strictly invisible (`null`) unless:
 *   (a) The open Drive/Office file is bound to an active Project in which the caller participates, OR
 *   (b) The open file is a generated Project Report with verified `[E#]` evidence references.
 */

export default function EditorGoalBar({ fileId, fileName }: EditorGoalSlotProps) {
  const t = useT();
  const { resourceGoals, snapshot, focusedProjectId, refresh } = useProjectIdentity({ type: FILE_RESOURCE, id: fileId });
  const [report, setReport] = useState<GoalReportArtifact | undefined>();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setReport(undefined);
    setDrawerOpen(false);
    // Query whether this open Office file is a generated Project report.
    void callCapability<{ report?: GoalReportArtifact }>(PROJECT_CAPABILITIES.reportForResource, {
      resource: { workspace: snapshot?.workspaceId, type: FILE_RESOURCE, id: fileId },
    })
      .then((res) => {
        if (active) setReport(res.report);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [fileId]);

  const primaryGoal = resourceGoals.find(item => item.id === focusedProjectId) ?? resourceGoals[0];

  const handlePinVersion = useCallback(async () => {
    if (!primaryGoal || !snapshot) return;
    setBusy("pin");
    setError("");
    setStatusNote("");
    try {
      const current = await callCapability<{
        nativeRevision?: number;
        versionNumber?: number;
        contentRevision?: string;
      }>("office.version.current", { id: fileId }).catch(() => undefined);
      const pinnedRevision = current?.nativeRevision !== undefined
        ? `collab:${current.nativeRevision}`
        : current?.contentRevision;
      await callCapability(PROJECT_CAPABILITIES.goalBind, {
        projectId: primaryGoal.id,
        resource: { workspace: snapshot?.workspaceId, type: FILE_RESOURCE, id: fileId },
        bindingRole: "primary_artifact",
        title: fileName,
        ...(pinnedRevision ? { pinnedRevision } : {}),
        ...(current?.nativeRevision !== undefined ? { pinnedNativeRevision: current.nativeRevision } : {}),
      });
      setStatusNote(
        current?.versionNumber
          ? t("projects.editorBar.pinnedVersion", { version: current.versionNumber })
          : t("projects.editorBar.pinnedCurrent"),
      );
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy("");
    }
  }, [fileId, fileName, primaryGoal, refresh, snapshot, t]);

  const handlePinAndLock = useCallback(async () => {
    if (!primaryGoal || !snapshot) return;
    setBusy("approve");
    setError("");
    setStatusNote("");
    try {
      const current = await callCapability<{
        nativeRevision?: number;
        versionNumber?: number;
        contentRevision?: string;
      }>("office.version.current", { id: fileId }).catch(() => undefined);
      const noteTag = current?.nativeRevision !== undefined
        ? `collab:${current.nativeRevision} · ${primaryGoal.title}`
        : primaryGoal.title;
      await callCapability(PROJECT_CAPABILITIES.goalBind, {
        projectId: primaryGoal.id,
        resource: { workspace: snapshot?.workspaceId, type: FILE_RESOURCE, id: fileId },
        bindingRole: "primary_artifact",
        title: fileName,
        ...(current?.nativeRevision !== undefined ? { pinnedRevision: `collab:${current.nativeRevision}`, pinnedNativeRevision: current.nativeRevision } : {}),
      });
      await callCapability("drive.file.lock", { id: fileId, reason: noteTag });
      setStatusNote(t("projects.editorBar.pinnedAndLocked"));
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy("");
    }
  }, [fileId, fileName, primaryGoal, refresh, snapshot, t]);

  if (!primaryGoal && !report) return null;

  return (
    <>
      <div
        data-testid="editor-goal-context-bar"
        role="region"
        aria-label={t("projects.editorBar.regionLabel")}
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px 12px",
          padding: "6px 14px",
          background: "var(--ow-color-surface-container-low)",
          borderBottom: "1px solid var(--ow-color-outline-variant)",
          fontSize: "var(--ow-font-size-12)",
          color: "var(--ow-color-on-surface)",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
          {primaryGoal && (
            <>
              <span style={{ fontWeight: 500 }}>{t("projects.editorBar.goalPrefix")}</span>
              <a
                href={`#/projects/p/${encodeURIComponent(primaryGoal.id)}`}
                data-testid="editor-goal-link"
                style={{ fontWeight: 600, color: "var(--ow-color-primary)", textDecoration: "none" }}
              >
                {primaryGoal.title}
              </a>
              <span style={{ color: "var(--ow-color-on-surface-variant)" }}>
                · {t(`workspace.project.role.${primaryGoal.myRole}`)}
              </span>
            </>
          )}
          {report && (
            <button
              type="button"
              className="text-button"
              data-testid="editor-attached-chain-toggle"
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              {t("projects.editorBar.attachedChain", { count: report.evidenceRefs.length })}
            </button>
          )}
          {statusNote && <span role="status" data-testid="editor-goal-status" style={{ color: "var(--ow-color-on-success-container)" }}>{statusNote}</span>}
          {error && <span role="alert" style={{ color: "var(--ow-color-error)" }}>{error}</span>}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {primaryGoal?.canCollectEvidence && (
            <button
              type="button"
              className="text-button"
              disabled={busy !== ""}
              data-testid="editor-goal-pin-version-btn"
              onClick={() => void handlePinVersion()}
            >
              {busy === "pin" ? t("projects.editorBar.working") : t("projects.editorBar.pinVersion")}
            </button>
          )}
          {primaryGoal?.canDecide && (
            <button
              type="button"
              className="text-button"
              disabled={busy !== ""}
              data-testid="editor-goal-approve-lock-btn"
              onClick={() => void handlePinAndLock()}
            >
              {busy === "approve" ? t("projects.editorBar.working") : t("projects.editorBar.pinAndLock")}
            </button>
          )}
        </div>
      </div>

      {drawerOpen && report && (
        <aside
          data-testid="editor-attached-chain-drawer"
          aria-label={t("projects.editorBar.drawerHeading")}
          style={{
            position: "fixed",
            top: "108px",
            right: "16px",
            bottom: "24px",
            width: "340px",
            maxWidth: "90vw",
            zIndex: 1100,
            overflowY: "auto",
            padding: "16px",
            borderRadius: "var(--ow-radius-12)",
            background: "var(--ow-color-surface)",
            border: "1px solid var(--ow-color-outline-variant)",
            boxShadow: "var(--ow-elevation-modal)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
            <strong style={{ fontSize: "var(--ow-font-size-14)" }}>{t("projects.editorBar.drawerHeading")}</strong>
            <button type="button" className="text-button" onClick={() => setDrawerOpen(false)}>
              {t("projects.editorBar.closeDrawer")}
            </button>
          </div>
          <p style={{ fontSize: "var(--ow-font-size-12)", color: "var(--ow-color-on-surface-variant)", marginTop: 0 }}>
            {t("projects.editorBar.drawerLead")}
          </p>
          <p style={{ fontSize: "var(--ow-font-size-12)" }}>
            <a href={`#/projects/p/${encodeURIComponent(report.projectId)}`}>
              {t("projects.editorBar.openGoalFromReport")}
            </a>
          </p>
          {report.evidenceRefs.length === 0 ? (
            <p style={{ fontSize: "var(--ow-font-size-12)", color: "var(--ow-color-on-surface-variant)" }}>
              {t("projects.editorBar.noEvidenceRefs")}
            </p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "8px" }}>
              {report.evidenceRefs.map((ref) => (
                <li
                  key={`${ref.tag}-${ref.href}`}
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--ow-radius-8)",
                    background: "var(--ow-color-surface-container-low)",
                    border: "1px solid var(--ow-color-outline-variant)",
                  }}
                >
                  <div style={{ fontSize: "var(--ow-font-size-12)", fontWeight: 600 }}>
                    [{ref.tag}] {ref.label}
                  </div>
                  <a
                    href={ref.href}
                    data-testid={`report-chain-ref-${ref.tag}`}
                    style={{ fontSize: "var(--ow-font-size-12)", color: "var(--ow-color-primary)" }}
                  >
                    {t("projects.editorBar.jumpToSource")}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </aside>
      )}
    </>
  );
}
