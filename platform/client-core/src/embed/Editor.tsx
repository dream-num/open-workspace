import { fileRef } from "@open-workspace/core/files";
import { useEffect, useRef, useState } from "react";
import { EMBED_PROTOCOL, embedRoutes, type EmbedContent, type EmbedErrorCode, type EmbedMutation, type EmbedResource, type EmbedWrite } from "@open-workspace/core/embedding";
import { editorFor, kindById } from "../apps";
import type { EditorSession } from "../editor/session";
import { formFactor } from "../formFactor";
import { getLocale, loadLocale, useT } from "../i18n";
import { ProductIcon } from "../shell";
import { LoadingBar } from "../ui/LoadingBar";
import { ArrowLeft } from "../ui/icons";
import { EmbedRequestError, type EmbedConnection } from "./connection";

type State = "loading" | "ready" | "saving" | "saved" | "error" | "conflict" | "unavailable";
const labels: Record<State, string> = {
  loading: "workspace.embedLoading", ready: "workspace.embedReady", saving: "workspace.embedSaving", saved: "workspace.embedSaved",
  error: "workspace.embedSaveFailed", conflict: "workspace.embedConflict", unavailable: "workspace.embedUnavailable",
};
type Props = { connection: EmbedConnection; workspace: string; file: EmbedResource; access: "edit" | "read" };

export default function EmbeddedEditor({ connection, workspace, file: { id, kind, name }, access }: Props) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const title = useRef(name);
  title.current = name;
  const [state, setState] = useState<State>("loading");
  const [attempt, setAttempt] = useState(0);
  const save = useRef<() => void>(() => {});
  const close = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const editable = access === "edit";
    const container = document.createElement("div");
    container.className = "univer-mount";
    host.current!.appendChild(container);
    let session: EditorSession | undefined;
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let saving = false;
    let paused = false;
    let touched = false;
    let dirty = false;
    const mutations: EmbedMutation[] = [];
    let content: EmbedContent;
    let awaitingReceipt: EmbedWrite | undefined;
    const touch = () => { touched = true; };
    const inputs = ["pointerdown", "keydown", "paste", "drop", "compositionstart"] as const;
    for (const type of inputs) container.addEventListener(type, touch, true);

    const report = (code: EmbedErrorCode) => connection.send({ protocol: EMBED_PROTOCOL, type: "error", code });
    function fail(error: unknown) {
      if (signal.aborted) return;
      paused = true;
      if (error instanceof EmbedRequestError && [401, 403, 404, 410].includes(error.status)) {
        container.hidden = true;
        setState("unavailable");
        report("unavailable");
      } else if (error instanceof EmbedRequestError && error.status === 409) {
        setState("conflict");
        report("conflict");
      } else {
        setState("error");
        report("save_failed");
      }
    }
    async function flush() {
      if (!session || !editable || saving || paused || signal.aborted) return;
      if (!awaitingReceipt && (content.writeMode === "snapshot" ? !dirty : !mutations.length)) return;
      saving = true;
      setState("saving");
      try {
        if (!awaitingReceipt) {
          const base = content.revision;
          const changeId = crypto.randomUUID();
          // Keep a frozen batch until its receipt arrives. Edits made meanwhile belong to the next revision.
          if (content.writeMode === "mutations") {
            const batch = structuredClone(mutations.slice(0, 2048));
            awaitingReceipt = { base, changeId, mutations: batch };
            mutations.splice(0, batch.length);
          } else {
            awaitingReceipt = { base, changeId, snapshot: structuredClone(session.save()), preview: session.preview() };
          }
          dirty = false;
        }
        const result = await connection.request<{ revision: number }>(embedRoutes.content, awaitingReceipt, signal);
        if (signal.aborted) return;
        awaitingReceipt = undefined;
        content.revision = result.revision;
        connection.send({ protocol: EMBED_PROTOCOL, type: "saved", resource: fileRef(workspace, id), revision: result.revision });
        setState("saved");
      } catch (error) {
        fail(error);
      } finally {
        saving = false;
        if (!paused && !signal.aborted && (dirty || mutations.length)) void flush();
      }
    }
    function schedule() {
      if (!editable || paused || signal.aborted) return;
      clearTimeout(timer);
      setState("saving");
      timer = setTimeout(() => void flush(), 360);
    }
    save.current = () => {
      if (!session || !editable || !touched) return;
      session.prepareSave?.();
      paused = false;
      void flush();
    };
    const pending = () => dirty || mutations.length > 0 || awaitingReceipt !== undefined || saving;
    let closing = false;
    /*
     * Closing, by the person or at the host's request: save what is pending, then tell the host whether all of it
     * was saved, so that an app dismisses its WebView only when nothing is lost or the person was told.
     */
    close.current = async () => {
      if (closing) return;
      closing = true;
      if (session && editable && touched) {
        clearTimeout(timer);
        session.prepareSave?.();
        paused = false;
      }
      const deadline = Date.now() + 15_000;
      while (session && editable && pending() && !paused && !signal.aborted && Date.now() < deadline) {
        if (saving) await new Promise((resolve) => setTimeout(resolve, 50));
        else await flush();
      }
      if (signal.aborted) return;
      connection.send({ protocol: EMBED_PROTOCOL, type: "closed", resource: fileRef(workspace, id), ...(session ? { revision: content.revision } : {}), saved: !pending() });
      closing = false;
    };
    connection.onClose(() => void close.current());
    const warn = (event: BeforeUnloadEvent) => {
      if (pending()) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    const load = async () => {
      const product = kindById(kind);
      const form = formFactor();
      const loader = product && editorFor(product, form);
      if (!loader) { setState("unavailable"); report("unavailable"); return; }
      const [module, fetched] = await Promise.all([loader(), connection.request<EmbedContent>(embedRoutes.content, undefined, signal)]);
      await loadLocale();
      if (signal.aborted) return;
      content = fetched;
      // Embeds are mounted from the scoped endpoint. The normal workspace session and its recovery cache belong to the main editor.
      const engine = await module.mount(container, { id, kind, name: title.current, parentId: null, createdAt: 0, modifiedAt: 0 }, content.snapshot, { locale: getLocale(), formFactor: form });
      if (signal.aborted) { engine.dispose(); return; }
      session = engine;
      if (!editable) {
        if (engine.readOnly) await engine.readOnly(true);
        else container.inert = true;
      }
      if (signal.aborted) return;
      stop = engine.watch({
        edited() { if (editable && touched && content.writeMode === "snapshot") { dirty = true; schedule(); } },
        mutation(change) { if (editable && touched && content.writeMode === "mutations") { mutations.push(change); schedule(); } },
        acted() {}, grew() {},
      });
      setState("ready");
    };
    setState("loading");
    void load().catch(() => {
      if (signal.aborted) return;
      setState("unavailable");
      report("unavailable");
    });
    return () => {
      // Edits this editor could not save are lost with it: a host that asks to close afterwards hears so.
      const unsaved = pending();
      connection.onClose(unsaved ? () => connection.send({ protocol: EMBED_PROTOCOL, type: "closed", resource: fileRef(workspace, id), saved: false }) : undefined);
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("beforeunload", warn);
      for (const type of inputs) container.removeEventListener(type, touch, true);
      stop?.();
      session?.dispose();
      container.remove();
    };
  }, [connection, workspace, id, kind, access, attempt]);

  return <main className="emb-editor">
    <header>
      {/* In an app's WebView the head carries the way back, as the phone editors' does; a portal has its own. */}
      {connection.host === "app" && <button className="emb-back" type="button" aria-label={t("workspace.close")} title={t("workspace.close")}
        onClick={() => close.current()}><ArrowLeft size={24} className="ow-mirror"/></button>}
      <ProductIcon kind={kind} size={28}/><h1>{name}</h1>
      {state !== "loading" && <span role="status">{t(state === "ready" && access === "read" ? "workspace.embedReadOnly" : labels[state])}</span>}
      {access === "edit" && ["ready", "saved", "error", "saving"].includes(state) && <button onClick={() => save.current()}>{t("workspace.embedSave")}</button>}
      {state === "conflict" && <button onClick={() => setAttempt((value) => value + 1)}>{t("workspace.embedReload")}</button>}
    </header>
    {state === "loading" && <LoadingBar label={t(labels.loading)}/>}
    <div className="emb-canvas" ref={host} hidden={state === "unavailable"}/>
  </main>;
}
