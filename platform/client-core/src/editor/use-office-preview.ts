import { useEffect, useRef, useState } from "react";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { kindById } from "../apps";
import { formFactor as currentFormFactor } from "../formFactor";
import { getLocale, loadLocale } from "../i18n";
import type { Kind, WorkspaceFile } from "../model";
import { serverStatus } from "../server";
import { errorText } from "../shell";
import { officeImportName } from "../uploads";
import type { EditorSession } from "./session";

type PreviewState = "loading" | "ready" | "error";

/** Mount original Office bytes or an existing document snapshot read-only, without creating a file in Drive. */
export function useOfficePreview(file: WorkspaceFile, source: Blob | { snapshot: unknown }, editorKind: Kind, unavailable: string, onSnapshot?: (snapshot: unknown) => void, passage?: KnowledgePassage) {
  const hostRef = useRef<HTMLDivElement>(null);
  const activeViewer = useRef<EditorSession | undefined>(undefined);
  const [passageStatus, setPassageStatus] = useState<"focused" | "unavailable">();
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  const [state, setState] = useState<PreviewState>("loading");
  const [offline, setOffline] = useState(false);
  const [errorDetail, setErrorDetail] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    let session: EditorSession | undefined;
    const host = hostRef.current;

    setState("loading");
    setOffline(false);
    setErrorDetail("");

    void (async () => {
      try {
        const status = await serverStatus(true);
        if (!alive) return;
        if (!status?.ok) {
          setOffline(true);
          setState("error");
          return;
        }

        const mod = await kindById(editorKind)?.editor?.();
        if (!alive) return;
        if (!mod) throw new Error(unavailable);
        await loadLocale();
        if (!alive) return;

        const previewFile: WorkspaceFile = { ...file, kind: editorKind, id: `preview:${file.id}` };
        const locale = getLocale();
        const form = currentFormFactor();

        let snapshot: unknown;
        if (source instanceof Blob) {
          // Convert the uploaded binary in a short-lived off-screen editor instance so the original file stays untouched.
          const converterHost = document.createElement("div");
          converterHost.className = "univer-mount dv-office-converter";
          converterHost.style.position = "fixed";
          converterHost.style.inset = "-9999px";
          converterHost.style.width = "800px";
          converterHost.style.height = "600px";
          converterHost.style.pointerEvents = "none";
          converterHost.style.opacity = "0";
          converterHost.setAttribute("aria-hidden", "true");
          document.body.appendChild(converterHost);

          let converter: EditorSession | undefined;
          try {
            converter = await mod.mount(converterHost, previewFile, undefined, { locale, formFactor: form });
            snapshot = await converter.exchange?.importFile?.(new File([source], officeImportName(file)));
          } finally {
            try {
              converter?.dispose();
            } catch {
              // Best-effort cleanup of the temporary converter instance.
            }
            converterHost.remove();
          }
          if (!alive) return;
          if (!snapshot) throw new Error(unavailable);
        } else {
          snapshot = source.snapshot;
        }

        onSnapshotRef.current?.(snapshot);

        if (!host) return;
        const mountNode = document.createElement("div");
        mountNode.className = "univer-mount";
        host.replaceChildren(mountNode);

        const viewer = await mod.mount(mountNode, previewFile, snapshot, {
          locale,
          formFactor: form,
          readOnly: true,
        });
        if (!alive) {
          try {
            viewer.dispose();
          } finally {
            mountNode.remove();
          }
          return;
        }

        session = viewer;
        activeViewer.current = viewer;
        void viewer.readOnly?.(true);
        setState("ready");
      } catch (error) {
        if (!alive) return;
        setErrorDetail(errorText(error));
        setState("error");
      }
    })();

    return () => {
      alive = false;
      activeViewer.current = undefined;
      const active = session;
      session = undefined;
      try {
        active?.dispose();
      } catch {
        // Ignore cleanup errors on unmount.
      }
      host?.replaceChildren();
    };
    // Only a change to the original file, conversion, or reader locale needs a new viewer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.savedAt, file.importName, file.mediaType, source, editorKind, attempt, unavailable]);

  // Resolving a new citation must not import the original again or recreate the viewer.
  useEffect(() => {
    setPassageStatus(undefined);
    const viewer = activeViewer.current;
    if (state !== "ready" || !viewer || !passage || passage.resource.id !== file.id || passage.anchor.kind === "file") return;
    let live = true;
    const frame = requestAnimationFrame(async () => {
      try {
        const focused = await viewer.focusPassage?.(passage);
        if (live) setPassageStatus(focused ? "focused" : "unavailable");
      } catch {
        if (live) setPassageStatus("unavailable");
      }
    });
    return () => { live = false; cancelAnimationFrame(frame); };
  }, [state, file.id, passage]);

  return { hostRef, state, offline, errorDetail, passageStatus, retry: () => setAttempt(value => value + 1) };
}
