import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useAppearance } from "@open-workspace/client-core/interface";
import { useSession } from "@open-workspace/client-core/account";
import { openForCollaboration } from "@open-workspace/client-core/storage";
import { editorFor, kindById } from "@open-workspace/client-core/apps";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import type { EditorSession, PresentationBridge, PresentationDeckState } from "@open-workspace/client-core/editor/session";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronLeft, ChevronRight, Clock3, ExternalLink, Eye, FileSpreadsheet, FileText, Lock, Maximize, Minimize, Moon, Presentation, StickyNote, StopCircle, Volume2, X } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import {
  applyPresentationOperation, isPresentableKind, orderedPresentationOperations, PRESENTATION_DEFAULTS,
  type CallPresentation, type PresentableKind, type PresentationEffectiveRights, type PresentationViewState,
} from "@open-workspace/core/call-presentation";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import {
  matchingFiles, intersectFollowerCapabilities, openInEditorHash, presenterSheetPosition, presenterSlideNumber,
} from "./presentation-helpers";
import type { HostingAgent } from "./AgentTile";
import { MEET_EVENTS } from "./common";

const capability = (id: string) => id;
const PRESENT_NARRATE = capability("meet.present.narrate");

async function narrationAvailability(): Promise<string | undefined> {
  const availability = await capabilityAvailability(PRESENT_NARRATE);
  return availability?.state === "ready" ? undefined : availability?.state === "not_configured" ? "" : availability?.reason ?? "";
}

/*
 * Presenting a workspace file in a call and following via Univer operations (MA4; AGH-130 to AGH-135; HAT-38 to HAT-41).
 *
 * - Presenter opens the file in its Office editor, captures whitelisted absolute view operations throttled at the
 *   organization's presentation throttle interval (default 200 ms), and sends them to the presentation view endpoint.
 * - For slide decks, the presenter gets in-call controls: previous, next, slide list, and presenter-only speaker notes
 *   (never shown to followers; AGH-134).
 * - Followers open the same file in its collaboration session (view-only, no local offline cache; AGH-131), replay
 *   received `liveshare.operation` events with `{ fromCollab: true }`, sync late joiners to the server's latest view
 *   state, and detach cleanly with a "Follow the presenter" button whenever they manually scroll or switch slides.
 */

interface PresentDialogProps {
  initialTitle?: string;
  call: string;
  presenting?: CallPresentation;
  host: boolean;
  agent?: HostingAgent;
  me?: string;
  listening: boolean;
  onError(message: string): void;
  onStarted(): void;
  onClose(): void;
}

const iconForKind = (kind: PresentableKind) =>
  kind === "slide" ? <Presentation size={18}/>
    : kind === "sheet" ? <FileSpreadsheet size={18}/>
    : <FileText size={18}/>;

/** Modal picker that lets an admitted participant choose a workspace file to present in the call. */
export function PresentFileDialog({ initialTitle, call, presenting, host, agent, me, listening, onError, onStarted, onClose }: PresentDialogProps) {
  const t = useT();
  const title = useId();
  const locale = useLocale(), zone = useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();
  const modified = new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "short", timeStyle: "short" });
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [problem, setProblem] = useState<string>();
  const [starting, setStarting] = useState<string>();
  const [query, setQuery] = useState(initialTitle ?? "");
  const [lecture, setLecture] = useState(!!initialTitle);
  const [resume, setResume] = useState(true);
  const matches = files && matchingFiles(files, query);
  const names = new Set<string>(), duplicates = new Set<string>();
  for (const file of matches ?? []) {
    if (names.has(file.name)) duplicates.add(file.name);
    names.add(file.name);
  }
  const [hear, setHear] = useState(false);
  const [unavailable, setUnavailable] = useState<string>();
  const canLecture = host && (agent?.delegation ? agent.delegation.appointedBy === me : agent?.appoint?.allowed);
  const refusal = host && !agent?.delegation && agent?.appoint && !agent.appoint.allowed
    ? t(`meet.hosting.refusal.${agent.appoint.reason ?? "not_host"}`) : undefined;
  useEffect(() => {
    if (!canLecture) return;
    let active = true;
    void narrationAvailability().then(reason => {
      if (active && reason !== undefined) setUnavailable(reason || t("meet.present.narrateUnavailable"));
    }, () => undefined);
    return () => { active = false; };
  }, [canLecture, t]);
  const [orgViewOnly, setOrgViewOnly] = useState(false);
  const [viewOnly, setViewOnly] = useState(false);

  useEffect(() => {
    let active = true;
    void callCapability<{ followerRightsPolicy?: "own" | "view_only" }>("meet.present.get", { call })
      .then((state) => {
        if (!active) return;
        if (state.followerRightsPolicy === "view_only") {
          setOrgViewOnly(true);
          setViewOnly(true);
        }
      })
      .catch(() => undefined);
    void fetch(routes.files, { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error(res.statusText);
        return (await res.json()) as WorkspaceFile[];
      })
      .then((list) => {
        if (!active) return;
        setFiles(list.filter((file) => !file.trashedAt && isPresentableKind(file.kind))
          .sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)));
      })
      .catch((error) => { if (active) setProblem(errorText(error)); });
    return () => { active = false; };
  }, [call]);

  const choose = async (file: WorkspaceFile) => {
    if (lecture && (!canLecture || unavailable || agent?.state === "held")) return;
    setStarting(file.id);
    setProblem(undefined);
    try {
      await callCapability("meet.present.start", {
        call,
        file: file.id,
        ...(presenting && host ? { takeover: true } : {}),
        ...(orgViewOnly || viewOnly ? { viewOnly: true } : {}),
      });
      // Start only the file the host explicitly chose. Keep ordinary presenting available
      // if appointment, microphone consent or speech becomes unavailable in the meantime.
      if (lecture) {
        try {
          if (!agent?.delegation) await callCapability("meet.agent.appoint", { call, hear });
          else if (hear && !listening) await callCapability("meet.listening.set", { call, on: true });
          await callCapability(PRESENT_NARRATE, {
            call, action: "lecture", file: file.id, resumeAfterQuestions: resume && (listening || hear),
          });
        } catch (error) {
          onError(errorText(error));
        }
      }
      onStarted();
      onClose();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setStarting(undefined);
    }
  };

  return <Modal className="mh-dialog mc-present-dialog" labelledBy={title} onClose={() => { if (!starting) onClose(); }}>
    <header className="mc-present-dialog-head">
      <h2 id={title}>{t("meet.present.pickTitle")}</h2>
      <button type="button" onClick={onClose} disabled={!!starting} aria-label={t("meet.close")}><X size={20}/></button>
    </header>
    {presenting && host && <p className="mc-present-dialog-note">{t("meet.present.takeoverNote", { name: presenting.presenter.name })}</p>}
    {(canLecture || lecture || refusal) && <div className="mc-present-ai">
      <label>
        <input type="checkbox" checked={lecture} disabled={!!starting || (!lecture && (!canLecture || !!unavailable || agent?.state === "held"))}
          onChange={event => setLecture(event.target.checked)} />
        {t("meet.present.lectureChoice")}
      </label>
      {agent?.state === "held" || unavailable || refusal
        ? <small>{agent?.state === "held" ? t("meet.present.narrateHeld") : refusal ?? unavailable}</small>
        : lecture && <>
          <small>{t(agent?.delegation ? "meet.present.lectureNotice" : "meet.present.lectureAppoint")}</small>
          {!listening && <label>
            <input type="checkbox" checked={hear} disabled={!!starting} onChange={event => setHear(event.target.checked)} />
            {t("meet.present.voiceChoice")}
          </label>}
          {(listening || hear) && <>
            <small>{t("meet.present.voiceHint")}</small>
            <label>
              <input type="checkbox" checked={resume} disabled={!!starting} onChange={event => setResume(event.target.checked)} />
              {t("meet.present.resumeAfterQuestions")}
            </label>
          </>}
        </>}
      {starting && lecture && <small role="status">{t("meet.present.preparingLecture")}</small>}
    </div>}
    <label className="mc-present-viewonly" data-testid="present-view-only-option">
      <input
        type="checkbox"
        checked={orgViewOnly || viewOnly}
        disabled={orgViewOnly || !!starting}
        data-testid="present-view-only-checkbox"
        onChange={(event) => setViewOnly(event.target.checked)}
      />
      <span>{t("meet.present.viewOnlyChoice")}</span>
      {orgViewOnly && <small className="mc-present-viewonly-hint">{t("meet.present.viewOnlyByOrg")}</small>}
    </label>
    {problem && <p className="mc-present-dialog-error" role="alert">{problem}</p>}
    {!files && !problem && <LoadingBar label={t("meet.present.loadingFiles")}/>}
    {files && files.length === 0 && <p className="mc-present-dialog-empty">{t("meet.present.noFiles")}</p>}
    {files && files.length > 0 && <input type="search" className="mc-present-search" aria-label={t("meet.present.search")}
      placeholder={t("meet.present.search")} value={query} disabled={!!starting} onChange={event => setQuery(event.target.value)}/>}
    {!!files?.length && !matches?.length && <p className="mc-present-dialog-empty" role="status">{t("meet.present.noMatch")}</p>}
    {matches && matches.length > 0 && <ul className="mc-present-file-list">
      {matches.map((file) => <li key={file.id}>
        <button type="button" className="mc-present-file-item" disabled={!!starting || (lecture && (!canLecture || !!unavailable || agent?.state === "held"))} data-file-id={file.id} onClick={() => void choose(file)}>
          <span className="mc-present-file-icon">{iconForKind(file.kind as PresentableKind)}</span>
          <span className="mc-present-file-name" title={file.name}>{file.name}
            {duplicates.has(file.name) && <small>{modified.format(file.modifiedAt)} · {file.id.slice(-8)}</small>}
          </span>
          <span className="mc-present-file-kind">{t(`meet.present.kind.${file.kind}`)}</span>
        </button>
      </li>)}
    </ul>}
  </Modal>;
}

interface HostingAgentPresentationInfo {
  appointed: boolean;
  held: boolean;
  state?: HostingAgent["state"];
  isAppointer: boolean;
}

/** A peer API can have the roster before it has the presenter's view. Read
 * that view on admission and live changes without polling on roster updates. */
export function usePresentedFile(call: string | undefined, local: CallPresentation | undefined) {
  const [revision, setRevision] = useState(0);
  const [remote, setRemote] = useState<{ call: string; value: CallPresentation }>();
  const refresh = () => setRevision(value => value + 1);
  useLiveEvents([MEET_EVENTS.presentationStarted, MEET_EVENTS.presentationStopped], event => {
    if (!call || event.subject !== call) return;
    setRemote(undefined);
    refresh();
  }, refresh);
  const hasLocal = !!local;
  useEffect(() => {
    setRemote(undefined);
    if (!call || hasLocal) return;
    let active = true;
    void callCapability<{ presentation?: CallPresentation }>("meet.present.get", { call }).then(({ presentation }) => {
      if (active && presentation) setRemote({ call, value: presentation });
    }).catch(() => { /* The next live change or reconnect retries the read. */ });
    return () => { active = false; };
  }, [call, hasLocal, revision]);
  return local ?? (call && remote?.call === call ? remote.value : undefined);
}

/** Kept by the room across file and presenter changes, never sent to the call. */
export function createFileAppearance() {
  let dark: boolean | undefined;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => dark,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setDarkMode(next: boolean) {
      dark = next;
      for (const listener of listeners) listener();
    },
  };
}

interface PresentationStageProps {
  appearance: ReturnType<typeof createFileAppearance>;
  call: string;
  presenting: CallPresentation;
  isPresenter: boolean;
  host: boolean;
  phone: boolean;
  hostingAgent?: HostingAgentPresentationInfo;
  onChanged(): void;
  onError(message: string): void;
}

function PlaybackTimer({ since }: { since: number }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return <span className="mc-file-pill mc-playback-timer" title={t("meet.present.elapsed")}>
    <Clock3 size={16}/>{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
  </span>;
}

/** Main call stage rendering the presented Univer editor with live presenter/follower sync, narration and deck controls. */
export function PresentationStage({ appearance, call, presenting, isPresenter, host, phone, hostingAgent, onChanged, onError }: PresentationStageProps) {
  const t = useT();
  const locale = useLocale();
  const account = useSession();
  const workspace = useAppearance();
  const localMode = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot);
  const dark = localMode ?? (workspace.resolvedTheme === "dark");
  const containerRef = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<PresentationBridge | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  followingRef.current = following;
  const [deck, setDeck] = useState<PresentationDeckState>();
  const [showSlides, setShowSlides] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [startedAt, setStartedAt] = useState(0);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [narratingLocal, setNarratingLocal] = useState(false);
  const [narrateWhy, setNarrateWhy] = useState<string>();
  const [effectiveRights, setEffectiveRights] = useState<PresentationEffectiveRights>();
  const [presenterView, setPresenterView] = useState<PresentationViewState | undefined>(presenting.view);
  const lastRevisionRef = useRef(0);

  const canTriggerNarration = Boolean(
    hostingAgent?.appointed &&
    hostingAgent.isAppointer &&
    (isPresenter || presenting.presenter.kind === "agent"),
  );
  const lecture = presenting.narration?.lecture;
  const playing = !!deck?.playing;
  const autoPlay = !!lecture && isPresenter;
  useEffect(() => {
    if (!playing) {
      setConsoleOpen(false);
      return;
    }
    setStartedAt(Date.now());
    setShowSlides(false);
    setShowNotes(false);
    const room = containerRef.current?.closest(".mc");
    const sync = () => setFull(document.fullscreenElement === room);
    document.addEventListener("fullscreenchange", sync);
    // Univer listens for navigation at document level, even when its surface is inert.
    const guard = (event: KeyboardEvent) => {
      if (isPresenter || event.ctrlKey || event.metaKey || event.altKey || !room?.getClientRects().length) return;
      if (["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "PageDown", "PageUp", "Escape"].includes(event.key)) {
        event.stopPropagation();
      } else if (event.key === " " || event.key === "Enter") {
        if (!(event.target instanceof Element && event.target.closest("button, a, input, select, textarea, [contenteditable]"))) event.stopPropagation();
      }
    };
    window.addEventListener("keydown", guard, true);
    return () => {
      window.removeEventListener("keydown", guard, true);
      document.removeEventListener("fullscreenchange", sync);
      if (room && document.fullscreenElement === room) void document.exitFullscreen();
      setFull(false);
    };
  }, [playing, isPresenter]);
  useEffect(() => {
    if (autoPlay && playing && !phone) setConsoleOpen(true);
  }, [autoPlay, playing, phone]);
  const toggleFull = async () => {
    try {
      if (full) await document.exitFullscreen();
      else await containerRef.current?.closest(".mc")?.requestFullscreen();
    } catch (error) {
      onError(errorText(error));
    }
  };
  const isNarrating = Boolean(presenting.narration?.active || narratingLocal || lecture === "playing");

  useEffect(() => {
    if (!canTriggerNarration) return;
    let active = true;
    void narrationAvailability().then(
      (reason) => { if (active) setNarrateWhy(reason === undefined ? undefined : reason || t("meet.present.narrateUnavailable")); },
      () => undefined,
    );
    return () => { active = false; };
  }, [canTriggerNarration, t]);

  const fileId = presenting.file.id;
  const fileKind = presenting.file.kind;
  const fileName = presenting.file.name;
  const userId = account?.principal?.user.id ?? "";
  const userName = account?.principal?.user.name ?? "";
  const userPicture = account?.principal?.user.picture;
  const latestViewRef = useRef<PresentationViewState | undefined>(presenting.view);
  latestViewRef.current = presenting.view;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !userId) return;
    let disposed = false;
    let session: EditorSession | undefined;
    const cleanups: Array<() => void> = [];
    setLoading(true);
    setLoadError(undefined);
    setFollowing(true);
    followingRef.current = true;
    lastRevisionRef.current = 0;

    void (async () => {
      try {
        const kindDef = kindById(fileKind);
        const loadModule = kindDef && editorFor(kindDef, phone ? "mobile" : "desktop");
        if (!loadModule) throw new Error(t("meet.present.unsupported"));

        const [editorModule, presentState] = await Promise.all([
          loadModule(),
          callCapability<{
            presentation?: CallPresentation;
            throttleMs: number;
            effectiveRights?: PresentationEffectiveRights;
          }>("meet.present.get", { call })
            .catch(() => ({ presentation: presenting, throttleMs: PRESENTATION_DEFAULTS.throttleMs, effectiveRights: undefined })),
        ]);
        if (disposed) return;

        const rights = presentState.effectiveRights;
        setEffectiveRights(rights);

        // AGH-136 / AGH-137: followers with their own Drive access load real Drive capabilities intersected with
        // effectiveRights; temporary viewers stay strictly view-only with copy/print/download/history disabled.
        let driveFile: WorkspaceFile | undefined;
        if (!isPresenter && rights?.access === "own") {
          driveFile = await fetch(routes.file(fileId), { credentials: "same-origin" })
            .then(async (res) => (res.ok ? (await res.json()) as WorkspaceFile : undefined))
            .catch(() => undefined);
          if (disposed) return;
        }

        const syntheticFile: WorkspaceFile = {
          id: fileId,
          name: fileName,
          kind: fileKind,
          parentId: driveFile?.parentId ?? null,
          createdAt: driveFile?.createdAt ?? presenting.since,
          modifiedAt: driveFile?.modifiedAt ?? presenting.since,
          ...(driveFile?.protected ? { protected: true } : {}),
          ...(isPresenter ? {} : {
            capabilities: intersectFollowerCapabilities(rights, driveFile?.capabilities),
          }),
        };

        const temporaryDeck = !isPresenter && fileKind === "slide" && rights?.access === "temporary";
        const slides = temporaryDeck ? (await openForCollaboration(fileId)).presentedSlides : undefined;
        if (disposed) return;
        if (temporaryDeck && !slides) throw new Error(t("meet.present.unsupported"));
        const mounted = await editorModule.mount(container, syntheticFile, slides, {
          locale,
          formFactor: phone ? "mobile" : "desktop",
          ...(temporaryDeck ? { readOnly: true } : {
            collaboration: { user: { id: userId, name: userName, ...(userPicture ? { avatar: userPicture } : {}) } },
          }),
          presentation: { role: isPresenter ? "presenter" : "follower", darkMode: appearance },
        });
        if (disposed) {
          mounted.dispose();
          return;
        }
        session = mounted;
        const bridge = mounted.presentation;
        bridgeRef.current = bridge;

        if (bridge?.deck) {
          setDeck(bridge.deck.state());
          cleanups.push(bridge.deck.subscribe((next) => { if (!disposed) setDeck(next); }));
        }

        const fetched = presentState.presentation?.view;
        const latest = latestViewRef.current;
        const initialView = (latest?.revision ?? 0) > (fetched?.revision ?? 0) ? latest : fetched;
        lastRevisionRef.current = initialView?.revision ?? 0;
        if (initialView && !disposed) setPresenterView(initialView);

        if (bridge && isPresenter) {
          // If taking over an ongoing presentation, land on its latest view first; otherwise publish initial view.
          if (initialView && Object.keys(initialView.operations).length) {
            await bridge.apply(orderedPresentationOperations(initialView));
            if (bridge.deck && !disposed) setDeck(bridge.deck.state());
          } else {
            const initialOps = bridge.currentView();
            for (const op of initialOps) {
              void callCapability("meet.present.view", {
                call, file: fileId, operation: op, initial: true,
                ...(bridge.memberId() ? { memberID: bridge.memberId() } : {}),
              }).catch(() => undefined);
            }
          }
          const throttleMs = presentState.throttleMs ?? PRESENTATION_DEFAULTS.throttleMs;
          cleanups.push(bridge.capture(throttleMs, (operation) => {
            if (disposed) return;
            void callCapability("meet.present.view", {
              call,
              file: fileId,
              operation,
              ...(bridge.memberId() ? { memberID: bridge.memberId() } : {}),
            }).catch(() => undefined);
          }));
        } else if (bridge) {
          // Follower: immediately sync late joiner to the latest absolute view state on the server.
          if (initialView && Object.keys(initialView.operations).length) {
            await bridge.apply(orderedPresentationOperations(initialView));
            if (bridge.deck && !disposed) setDeck(bridge.deck.state());
          }
          // Listen for live trusted `liveshare.operation` broadcasts over the collaboration room.
          // Always update `presenterView` so detached followers see the presenter's live slide/cell position (AGH-136).
          cleanups.push(bridge.listen((ops) => {
            if (disposed) return;
            setPresenterView((prev) => ops.reduce((acc, op) => applyPresentationOperation(acc, op, Date.now()), prev));
            if (ops.some(op => op.id === "slide.operation.presentation.go-to-slide")) {
              followingRef.current = true;
              setFollowing(true);
            }
            if (!followingRef.current) return;
            void bridge.apply(ops).then(() => {
              if (bridge.deck && !disposed) setDeck(bridge.deck.state());
            });
          }));
          cleanups.push(bridge.onLocalNavigation(() => {
            if (disposed || bridge.deck?.state().playing) return;
            followingRef.current = false;
            setFollowing(false);
          }));
        }

        if (!disposed) setLoading(false);
      } catch (error) {
        if (!disposed) {
          setLoading(false);
          setLoadError(errorText(error));
        }
      }
    })();

    return () => {
      disposed = true;
      bridgeRef.current = undefined;
      for (const stop of cleanups) stop();
      session?.dispose();
    };
  }, [appearance, call, fileId, fileKind, fileName, isPresenter, locale, phone, userId, userName, userPicture]);

  // Fallback catch-up if CallSnapshot brings a newer view revision (updates presenter position even when detached).
  const snapshotRevision = presenting.view?.revision ?? 0;
  useEffect(() => {
    if (!presenting.view || snapshotRevision <= lastRevisionRef.current) return;
    lastRevisionRef.current = snapshotRevision;
    setPresenterView(presenting.view);
    // A lecture advances the shared view on the server. Its presenter follows those
    // revisions too, but must never replay their own earlier manual navigation.
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const playback = presenting.view.operations["slide.operation.presentation.go-to-slide"];
    if (isPresenter && !lecture) return;
    if (!isPresenter && !following) {
      if (!playback) return;
      followingRef.current = true;
      setFollowing(true);
    }
    void bridge.apply(orderedPresentationOperations(presenting.view)).then(() => {
      if (bridge.deck) setDeck(bridge.deck.state());
    });
  }, [isPresenter, lecture, following, snapshotRevision, presenting.view]);

  const stopPresenting = useCallback(async () => {
    setBusy(true);
    try {
      await callCapability("meet.present.stop", { call });
      onChanged();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  }, [call, onChanged, onError]);

  const startNarration = useCallback(async () => {
    setNarratingLocal(true);
    try {
      await callCapability(PRESENT_NARRATE, { call });
      onChanged();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setNarratingLocal(false);
    }
  }, [call, onChanged, onError]);

  const controlNarration = useCallback(async (action: "lecture" | "pause" | "resume" | "stop") => {
    setBusy(true);
    try {
      await callCapability(PRESENT_NARRATE, { call, action });
      setNarratingLocal(false);
      onChanged();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  }, [call, onChanged, onError]);

  const takeOver = useCallback(async () => {
    setBusy(true);
    try {
      await callCapability("meet.present.start", { call, file: fileId, takeover: true });
      onChanged();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  }, [call, fileId, onChanged, onError]);

  const followPresenter = useCallback(async () => {
    setBusy(true);
    try {
      const latest = await callCapability<{ presentation?: CallPresentation; effectiveRights?: PresentationEffectiveRights }>("meet.present.get", { call });
      if (latest.effectiveRights) setEffectiveRights(latest.effectiveRights);
      const view = latest.presentation?.view ?? latestViewRef.current;
      if (view) setPresenterView(view);
      const bridge = bridgeRef.current;
      setFollowing(true);
      followingRef.current = true;
      if (bridge && view) {
        lastRevisionRef.current = view.revision;
        await bridge.apply(orderedPresentationOperations(view));
        if (bridge.deck) setDeck(bridge.deck.state());
      }
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  }, [call, onError]);

  const Preview = bridgeRef.current?.deck?.Preview;
  const nextSlide = deck && deck.slides[deck.activeIndex + 1];
  const activeSlide = deck && deck.activeIndex >= 0 ? deck.slides[deck.activeIndex] : undefined;
  const narrateDisabledReason = hostingAgent?.held ? t("meet.present.narrateHeld") : narrateWhy;
  const narrateLabel = t(fileKind === "slide" ? "meet.present.narrateSlide" : "meet.present.narratePage");
  const narratingText = presenting.narration?.pageNumber && presenting.narration?.totalPages
    ? t("meet.present.narratingPage", { current: presenting.narration.pageNumber, total: presenting.narration.totalPages })
    : t("meet.present.narrating");

  const effectiveView = presenterView ?? presenting.view;
  const slidePos = fileKind === "slide" ? presenterSlideNumber(effectiveView, deck) : undefined;
  const sheetPos = fileKind === "sheet" ? presenterSheetPosition(effectiveView) : undefined;
  const detachedLabel = slidePos !== undefined
    ? t("meet.present.presenterOnSlide", { name: presenting.presenter.name, n: slidePos })
    : sheetPos !== undefined
      ? t("meet.present.presenterAtCell", { name: presenting.presenter.name, cell: sheetPos.cell })
      : t("meet.present.browsingOwn", { name: presenting.presenter.name });

  const openEditorLabel = fileKind === "sheet"
    ? t("meet.present.openInSheets")
    : fileKind === "slide"
      ? t("meet.present.openInSlides")
      : fileKind === "pdf"
        ? t("meet.present.openInPdf")
        : t("meet.present.openInDocs");
  const openEditorHash = openInEditorHash(fileId, fileKind, effectiveView);
  const canOpenInEditor = isPresenter || effectiveRights?.access === "own";
  const openDisabledReason = !canOpenInEditor ? t("meet.present.temporaryAccessOnly") : undefined;

  const rightsBannerReason = !isPresenter ? effectiveRights?.viewOnlyReason : undefined;
  const rightsBannerText = rightsBannerReason === "temporary"
    ? t("meet.present.temporaryAccessOnly")
    : rightsBannerReason === "organization"
      ? t("meet.present.viewOnlyOrgBanner")
      : rightsBannerReason === "presenter"
        ? t("meet.present.viewOnlyPresenterBanner", { name: presenting.presenter.name })
        : undefined;

  const showBar = !playing || isPresenter || host;
  const themeLabel = t(dark ? "meet.present.lightMode" : "meet.present.darkMode");
  const themeButton = <button type="button" className="mc-file-btn mc-file-theme" data-testid="presentation-theme"
    title={themeLabel} aria-label={themeLabel} aria-pressed={dark} disabled={loading || !!loadError}
    onClick={() => appearance.setDarkMode(!dark)}>
    <Moon size={18} filled={dark}/>
  </button>;
  return <div
    className="mc-file-stage"
    data-testid="presentation-stage"
    data-file-id={fileId}
    data-playback={String(playing)}
    data-role={isPresenter ? "presenter" : "follower"}
    data-following={String(isPresenter || following)}
    data-access={isPresenter ? "own" : (effectiveRights?.access ?? "")}
    data-can-edit={String(Boolean(isPresenter || effectiveRights?.canEdit))}
    data-can-comment={String(Boolean(isPresenter || effectiveRights?.canComment))}
    data-view-only-reason={rightsBannerReason ?? ""}
    data-narrating={String(isNarrating)}
    data-active-slide={deck?.activeId ?? ""}
    data-active-slide-index={deck ? String(deck.activeIndex) : ""}
  >
    {showBar && <div className="mc-file-bar" data-testid="presentation-bar" role="status">
      <div className="mc-file-bar-title">
        {iconForKind(fileKind)}
        <span className="mc-file-name">{fileName}</span>
        {!playing && <span className="mc-file-who" data-testid="presentation-presenter-position">
          {isPresenter
            ? t("meet.present.youArePresenting")
            : following
              ? t("meet.present.following", { name: presenting.presenter.name })
              : detachedLabel}
        </span>}
        {isPresenter && playing && consoleOpen && <PlaybackTimer since={startedAt}/>}
      </div>
      <div className="mc-file-bar-actions">
        {themeButton}
        {playing && hostingAgent && !isNarrating && (hostingAgent.held || lecture === "paused") && (
          <span className="mc-file-pill" data-testid="presentation-paused">
            {t(hostingAgent.held ? "meet.hosting.state.held"
              : hostingAgent.state === "thinking" ? "meet.hosting.state.thinking"
                : hostingAgent.state === "speaking" ? "meet.hosting.state.speaking" : "meet.present.paused")}
          </span>
        )}
        {isNarrating && (
          <span className="mc-file-pill narrating" data-testid="presentation-narrating">
            <Volume2 size={14}/>{narratingText}
          </span>
        )}
        {canTriggerNarration && (lecture || !isNarrating) && (
          <button
            type="button"
            className="mc-file-btn primary"
            disabled={busy || (lecture !== "playing" && !!narrateDisabledReason)}
            title={lecture !== "playing" ? narrateDisabledReason : undefined}
            data-testid="presentation-lecture"
            onClick={() => void controlNarration(lecture === "playing" ? "pause" : lecture === "paused" ? "resume" : "lecture")}
          >
            {lecture === "playing" ? t("meet.present.pauseLecture") : lecture === "paused" ? t("meet.present.resumeLecture") : t("meet.present.startLecture")}
          </button>
        )}
        {canTriggerNarration && (isNarrating || lecture ? (
          <button type="button" className="mc-file-btn" disabled={busy} data-testid="presentation-narration-stop" onClick={() => void controlNarration("stop")}>
            <StopCircle size={16}/>{t("meet.present.stopNarration")}
          </button>
        ) : (
          <button
            type="button"
            className="mc-file-btn"
            disabled={busy || !!narrateDisabledReason}
            title={narrateDisabledReason ?? narrateLabel}
            data-testid="presentation-narrate"
            onClick={() => void startNarration()}
          >
            <Volume2 size={16}/>{narrateLabel}
          </button>
        ))}
        {!isPresenter && !following && (
          <button type="button" className="mc-file-btn primary" disabled={busy} data-testid="presentation-follow" onClick={() => void followPresenter()}>
            <Eye size={16}/>{t("meet.present.followPresenter")}
          </button>
        )}
        {!isPresenter && following && !playing && (
          <span className="mc-file-pill" data-testid="presentation-following">{t("meet.present.followingBadge")}</span>
        )}
        {!playing && <button
          type="button"
          className="mc-file-btn"
          disabled={!canOpenInEditor}
          title={openDisabledReason ?? openEditorLabel}
          data-testid="presentation-open-editor"
          data-href={openEditorHash}
          onClick={() => {
            if (!canOpenInEditor) return;
            window.open(`${window.location.origin}${window.location.pathname}${openEditorHash}`, "_blank", "noopener,noreferrer");
          }}
        >
          <ExternalLink size={16}/>{openEditorLabel}
        </button>}
        {!isPresenter && host && (
          <button type="button" className="mc-file-btn" disabled={busy} data-testid="presentation-takeover" onClick={() => void takeOver()}>
            {t("meet.present.takeOver")}
          </button>
        )}
        {(isPresenter || host) && (
          <button type="button" className="mc-file-btn mc-file-stop" disabled={busy} data-testid="presentation-stop" onClick={() => void stopPresenting()}>
            <StopCircle size={16}/>{t("meet.control.stopPresenting")}
          </button>
        )}
      </div>
    </div>}
    {!playing && rightsBannerText && (
      <div className="mc-file-rights-banner" role="status" data-testid="presentation-rights-banner" data-reason={rightsBannerReason}>
        <Lock size={14}/><span>{rightsBannerText}</span>
      </div>
    )}

    <div className="mc-file-workspace">
      <div className="mc-file-canvas-wrap" data-dimmed={dark && fileKind === "pdf"}>
        {loading && <div className="mc-file-loading"><LoadingBar label={t("meet.present.loadingEditor")}/></div>}
        {loadError && <div className="mc-file-error" role="alert">{loadError}</div>}
        <div ref={containerRef} className="mc-file-canvas" data-testid="presentation-editor" inert={playing && !isPresenter}/>
        {playing && <div className="mc-playback-tools">
          {!showBar && themeButton}
          {document.fullscreenEnabled && <button type="button" className="mc-file-btn"
            onClick={() => void toggleFull()} data-testid="presentation-fullscreen">
            {full ? <Minimize size={16}/> : <Maximize size={16}/>}
            {t(full ? "meet.present.exitFullscreen" : "meet.present.fullscreen")}
          </button>}
        </div>}
      </div>

      {/* Presenter-only slide list and speaker notes drawer (AGH-134; never rendered for followers). */}
      {isPresenter && fileKind === "slide" && deck && (showSlides || showNotes || consoleOpen) && (
        <aside className="mc-file-side" data-testid="presentation-presenter-side">
          {consoleOpen && nextSlide && Preview && <div className="mc-file-preview" data-testid="presentation-preview">
            <h3><Presentation size={16}/>{t("meet.present.preview")}</h3>
            <div inert><Preview key={nextSlide.id} slideId={nextSlide.id} index={nextSlide.index}/></div>
          </div>}
          {showSlides && <div className="mc-file-slides" data-testid="presentation-slide-list">
            <h3>{t("meet.present.slides")}</h3>
            <ol>
              {deck.slides.map((slide) => <li key={slide.id}>
                <button
                  type="button"
                  className={slide.id === deck.activeId ? "active" : undefined}
                  aria-current={slide.id === deck.activeId ? "step" : undefined}
                  data-slide-id={slide.id}
                  onClick={() => void bridgeRef.current?.deck?.goTo(slide.id)}
                >
                  <span className="mc-slide-num">{slide.index + 1}</span>
                  <span className="mc-slide-title">{slide.title || t("meet.present.slideNumber", { number: slide.index + 1 })}</span>
                </button>
              </li>)}
            </ol>
          </div>}
          {(showNotes || consoleOpen) && <div className="mc-file-notes" data-testid="presentation-notes">
            <h3><StickyNote size={16}/>{t("meet.present.speakerNotes")}</h3>
            <p className="mc-file-notes-hint"><Lock size={14}/>{t("meet.present.speakerNotesPrivate")}</p>
            <div className="mc-file-notes-body">{activeSlide?.speakerNotes || t("meet.present.noNotes")}</div>
          </div>}
        </aside>
      )}
    </div>

    {/* Presenter-only in-call deck controls bar: previous, slide count, next, slide list, speaker notes (AGH-134). */}
    {isPresenter && fileKind === "slide" && deck && deck.slides.length > 0 && (
      <div className="mc-deck-controls" data-testid="presentation-deck-controls">
        <button
          type="button"
          className="mc-deck-btn"
          aria-label={t("meet.present.previousSlide")}
          disabled={deck.activeIndex <= 0}
          data-testid="presentation-prev"
          onClick={() => void bridgeRef.current?.deck?.previous()}
        >
          <ChevronLeft size={18}/>
        </button>
        <span className="mc-deck-count" data-testid="presentation-slide-counter">
          {t("meet.present.slideOf", { current: Math.max(1, deck.activeIndex + 1), total: deck.slides.length })}
        </span>
        <button
          type="button"
          className="mc-deck-btn"
          aria-label={t("meet.present.nextSlide")}
          disabled={deck.activeIndex < 0 || deck.activeIndex >= deck.slides.length - 1}
          data-testid="presentation-next"
          onClick={() => void bridgeRef.current?.deck?.next()}
        >
          <ChevronRight size={18}/>
        </button>
        <span className="mc-deck-sep" aria-hidden="true"/>
        <button type="button" className="mc-deck-toggle on" data-testid="presentation-play" onClick={() => {
          const controls = bridgeRef.current?.deck;
          if (playing) controls?.stop();
          else if (!controls?.play()) onError(t("meet.present.noPlayableSlides"));
        }}>
          <Presentation size={16}/>{t(playing ? "meet.present.exitPlayback" : "meet.present.play")}
        </button>
        {playing ? <button type="button" className="mc-deck-toggle" aria-pressed={consoleOpen}
          data-testid="presentation-console" onClick={() => setConsoleOpen(value => !value)}>
          <StickyNote size={16} filled={consoleOpen}/>{t("meet.present.presenterView")}
        </button> : <>
          <button
            type="button"
            className={`mc-deck-toggle ${showSlides ? "on" : ""}`}
            aria-pressed={showSlides}
            data-testid="presentation-toggle-slides"
            onClick={() => setShowSlides((v) => !v)}
          >
            {t("meet.present.slides")}
          </button>
          <button
            type="button"
            className={`mc-deck-toggle ${showNotes ? "on" : ""}`}
            aria-pressed={showNotes}
            data-testid="presentation-toggle-notes"
            onClick={() => setShowNotes((v) => !v)}
          >
            <StickyNote size={16} filled={showNotes}/>{t("meet.present.speakerNotes")}
          </button>
        </>}
      </div>
    )}
  </div>;
}
