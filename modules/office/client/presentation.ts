import {
  CommandType, ICommandService, IUniverInstanceService, ThemeService, UniverInstanceType, type ICommandInfo, type IExecutionOptions, type Univer,
} from "@univerjs/core";
import { IRenderManagerService } from "@univerjs/engine-render";
import { CollaborationEvent } from "@univerjs-pro/collaboration";
import { CollaborationSessionService, type CollaborationSession } from "@univerjs-pro/collaboration-client";
import type { PdfDocumentModel } from "@univerjs-pro/pdfs";
import type { ILiveShareOperation } from "@univerjs/protocol";
import type { PresentationBridge, PresentationDeckState, PresentationSlideInfo } from "@open-workspace/client-core/editor/session";
import {
  PRESENTATION_OPERATIONS, orderedPresentationOperations, validatePresentationOperation,
  type PresentableKind, type PresentationViewOperation,
} from "@open-workspace/core/call-presentation";

/*
 * Client-side bridge between a mounted Univer editor and a Meet call presentation (MA4; AGH-130 to AGH-135).
 *
 * - Presenter: captures whitelisted Univer OPERATION commands (plus Doc viewport scroll and PDF active page),
 *   throttled leading+trailing per operation id at `throttleMs` (default 200 ms), and sends them to the server.
 * - Follower: subscribes to trusted `liveshare.operation` events on the file's `CollaborationSession`, validates every
 *   operation against the strict per-editor whitelist (never mutations), applies them with `{ fromCollab: true }`, and
 *   detects manual local navigation (`!fromCollab`) so the UI can detach and offer "Follow the presenter".
 * - Deck controls (AGH-134): reads the slide list, active slide and presenter-only speaker notes from the slide unit.
 */

export interface OperationThrottle {
  push(operation: PresentationViewOperation): void;
  dispose(): void;
}

/**
 * Leading + trailing throttle keyed by operation id (matching Univer's `SAME_OPERATION_SHARE_INTERVAL`, 200 ms):
 * the first move of a type goes out right away, rapid repeats collapse to the latest absolute position, and the final
 * position always fires once the interval elapses.
 */
export function createOperationThrottle(
  intervalMs: number,
  emit: (operation: PresentationViewOperation) => void,
  clock: { now(): number; setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>; clearTimeout(id: ReturnType<typeof setTimeout>): void } = {
    now: Date.now,
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  },
): OperationThrottle {
  const wait = Math.max(0, intervalMs);
  const entries = new Map<string, { lastSent: number; pending?: PresentationViewOperation; timer?: ReturnType<typeof setTimeout> }>();

  return {
    push(operation) {
      const now = clock.now();
      // An editor selection and a playback position replace one another, including pending trailing updates.
      const key = operation.id === "slide.operation.presentation.go-to-slide" ? "slide.operation.set-active-slide" : operation.id;
      let entry = entries.get(key);
      if (!entry) {
        entry = { lastSent: now };
        entries.set(key, entry);
        emit(operation);
        return;
      }
      const elapsed = now - entry.lastSent;
      if (elapsed >= wait && !entry.timer) {
        entry.lastSent = now;
        entry.pending = undefined;
        emit(operation);
        return;
      }
      entry.pending = operation;
      if (!entry.timer) {
        const delay = Math.max(0, wait - elapsed);
        entry.timer = clock.setTimeout(() => {
          entry!.timer = undefined;
          const next = entry!.pending;
          entry!.pending = undefined;
          if (next) {
            entry!.lastSent = clock.now();
            emit(next);
          }
        }, delay);
      }
    },
    dispose() {
      for (const entry of entries.values()) {
        if (entry.timer !== undefined) clock.clearTimeout(entry.timer);
      }
      entries.clear();
    },
  };
}

/**
 * Normalizes a captured Univer OPERATION command into the strict wire schema expected by the presentation view endpoint.
 * Strips undefined/internal keys and refuses anything outside the editor kind's whitelist (never mutations).
 */
export function normalizeCapturedOperation(
  kind: PresentableKind,
  unitId: string,
  commandId: string,
  rawParams: unknown,
): PresentationViewOperation | undefined {
  if (!(PRESENTATION_OPERATIONS[kind] as readonly string[]).includes(commandId)) return undefined;
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) return undefined;
  const p = rawParams as Record<string, unknown>;
  if (typeof p.unitId === "string" && p.unitId !== unitId) return undefined;

  let params: Record<string, unknown>;
  switch (commandId) {
    case "slide.operation.set-active-slide":
      params = { unitId, subUnitId: p.subUnitId };
      break;
    case "slide.operation.set-zoom-ratio":
      params = { unitId, zoomRatio: p.zoomRatio };
      break;
    case "slides-ui.operation.set-pointer":
      params = {
        unitId,
        subUnitId: p.subUnitId,
        pointer: p.pointer === null ? null : (p.pointer && typeof p.pointer === "object"
          ? { x: (p.pointer as Record<string, unknown>).x, y: (p.pointer as Record<string, unknown>).y }
          : p.pointer),
      };
      break;
    case "slide.operation.presentation.go-to-slide":
      params = { slideId: p.slideId };
      break;
    case "sheet.operation.set-worksheet-active":
      params = { unitId, subUnitId: p.subUnitId };
      break;
    case "sheet.operation.set-scroll":
      params = {
        unitId,
        sheetId: p.sheetId,
        offsetX: p.offsetX ?? 0,
        offsetY: p.offsetY ?? 0,
        sheetViewStartRow: p.sheetViewStartRow,
        sheetViewStartColumn: p.sheetViewStartColumn,
        ...(p.duration !== undefined ? { duration: p.duration } : {}),
        ...(p.screenRatioX !== undefined ? { screenRatioX: p.screenRatioX } : {}),
        ...(p.screenRatioY !== undefined ? { screenRatioY: p.screenRatioY } : {}),
      };
      break;
    case "sheet.operation.set-zoom-ratio":
      params = {
        unitId,
        subUnitId: p.subUnitId,
        zoomRatio: p.zoomRatio,
        ...(p.zoomToFit !== undefined ? { zoomToFit: p.zoomToFit } : {}),
      };
      break;
    case "sheet.operation.scroll-to-range": {
      const range = p.range && typeof p.range === "object" ? p.range as Record<string, unknown> : undefined;
      params = {
        unitId,
        range: range ? { startRow: range.startRow, startColumn: range.startColumn, endRow: range.endRow, endColumn: range.endColumn } : p.range,
        ...(p.forceTop !== undefined ? { forceTop: p.forceTop } : {}),
        ...(p.forceLeft !== undefined ? { forceLeft: p.forceLeft } : {}),
      };
      break;
    }
    case "doc.operation.set-zoom-ratio":
      params = { unitId, zoomRatio: p.zoomRatio };
      break;
    case "doc.operation.set-scroll":
      params = { unitId, scrollX: p.scrollX, scrollY: p.scrollY };
      break;
    case "pdf.operation.set-zoom-ratio":
      params = { unitId, zoomRatio: p.zoomRatio };
      break;
    case "pdf.operation.set-page":
      params = { unitId, pageId: p.pageId };
      break;
    default:
      return undefined;
  }

  const checked = validatePresentationOperation(kind, unitId, { id: commandId, params });
  return checked.ok ? checked.operation : undefined;
}

/**
 * Decides whether a locally executed Univer command should detach a follower from live presenter tracking (AGH-136):
 * detaches on local edits, comments, selections, scrolling, zoom, or slide/sheet/page changes — NEVER on remote
 * collaboration events (`fromCollab`) and NEVER on pointer movement alone (`slides-ui.operation.set-pointer`).
 */
export function shouldDetachFollower(
  kind: PresentableKind,
  unitId: string,
  command: Readonly<ICommandInfo>,
  options?: IExecutionOptions,
): boolean {
  if (options?.fromCollab) return false;
  if (command.id === "slides-ui.operation.set-pointer") return false;
  const params = command.params && typeof command.params === "object" && !Array.isArray(command.params)
    ? command.params as Record<string, unknown>
    : undefined;
  const matchesUnit = !params?.unitId || params.unitId === unitId;

  if (command.type === CommandType.MUTATION) {
    return matchesUnit;
  }
  if (command.type === CommandType.COMMAND) {
    if (/(?:add|update|delete|reply|solve|unsolve)[-.]?comment|thread-comment\.(?:command|mutation)\./i.test(command.id)) {
      return matchesUnit;
    }
    return false;
  }
  if (command.type === CommandType.OPERATION) {
    if (command.id === "sheet.operation.set-selections" || command.id === "doc.operation.set-selections") {
      return params?.unitId === unitId;
    }
    if (command.id === "slide.operation.select-elements" || command.id === "drawing.operation.set-focus") {
      return matchesUnit;
    }
    return Boolean(normalizeCapturedOperation(kind, unitId, command.id, command.params));
  }
  return false;
}

/** Parses and validates operations carried in a trusted `liveshare.operation` collaboration event. */
export function parseLiveShareOperations(
  kind: PresentableKind,
  unitId: string,
  payload: ILiveShareOperation | undefined,
): PresentationViewOperation[] {
  if (!payload || payload.unitID !== unitId || !payload.operations) return [];
  const valid: PresentationViewOperation[] = [];
  for (const entry of Object.values(payload.operations)) {
    if (!entry || typeof entry.id !== "string") continue;
    let params: unknown;
    try {
      params = entry.params ? JSON.parse(entry.params) : {};
    } catch {
      continue;
    }
    const checked = validatePresentationOperation(kind, unitId, { id: entry.id, params });
    if (checked.ok) valid.push(checked.operation);
  }
  return orderedPresentationOperations({ operations: Object.fromEntries(valid.map((op) => [op.id, op])), revision: 0, updatedAt: 0 });
}

interface SlidePageLike {
  getId(): string;
  getData(): { title?: string; speakerNotes?: string; skipped?: boolean };
}
interface SlideModelLike {
  pageManager?: {
    getSlides(): SlidePageLike[];
    getActiveSlide(): SlidePageLike | undefined;
  };
}
interface WorkbookLike {
  getActiveSheet?(): { getSheetId(): string } | null | undefined;
}

export async function createPresentationBridge(
  univer: Univer,
  kind: PresentableKind,
  unitId: string,
  container: HTMLElement,
  role: "presenter" | "follower" = "follower",
): Promise<PresentationBridge> {
  const injector = univer.__getInjector();
  const playback = kind === "slide" ? (await import("./slide-playback")).slidePlayback(injector, unitId) : undefined;
  const player = playback?.service;
  const commandService = injector.get(ICommandService);
  const instanceService = injector.get(IUniverInstanceService);

  // AGH-134: speaker notes are visible to the presenter alone; block Univer's right-click notes dialog for followers.
  if (role === "follower" && kind === "slide") {
    const notesDialogId = "slide.operation.contextmenu.open-speaker-notes-dialog";
    if (commandService.hasCommand(notesDialogId)) commandService.unregisterCommand(notesDialogId);
    commandService.registerCommand({ id: notesDialogId, type: CommandType.OPERATION, handler: () => false });
  }

  let collabSession: CollaborationSession | undefined;
  const sessionReady: Promise<CollaborationSession | undefined> = (() => {
    try {
      return injector.get(CollaborationSessionService).requireSession(unitId).then((session) => {
        collabSession = session;
        return session;
      }).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  })();

  const pdfUI = kind === "pdf" ? await import("@univerjs-pro/pdfs-ui") : undefined;
  const pdfRuntime = pdfUI && injector.get(pdfUI.IPdfEditorRuntimeService);

  // The read-only PDF viewer virtualizes pages and does not consume editor navigation.
  // Keep it read-only and move only the viewer inside this presentation.
  const viewerSelector = '[data-pdf-readonly="true"][data-pdf-scroll-container]';
  function showPdfPage(pageId: string) {
    if (!pdfRuntime || !pdfUI) return;
    const viewer = container.querySelector<HTMLElement>(viewerSelector);
    if (!viewer) {
      pdfRuntime.navigateToPage(unitId, pageId);
      return;
    }
    const target = viewer.querySelector<HTMLElement>(`[data-pdf-page-id="${CSS.escape(pageId)}"]`);
    if (target) {
      viewer.scrollTop += target.getBoundingClientRect().top - viewer.getBoundingClientRect().top;
      return;
    }

    // An offscreen page has no DOM anchor. Use the SDK's rotated, scaled page
    // heights and derive the spacing from the viewer's own scroll extent.
    const model = instanceService.getUnit<PdfDocumentModel>(unitId, UniverInstanceType.UNIVER_PDF);
    const pages = model?.getMaterializedDocument().pages;
    if (!pages?.length) return;
    const index = pages.findIndex(page => page.id === pageId);
    if (index < 0) return;
    const zoom = pdfRuntime.getState(unitId)?.ephemeral.viewport?.zoom;
    let total = 0;
    let top = 0;
    for (const [i, page] of pages.entries()) {
      if (i === index) top = total;
      total += pdfUI.createPdfCanvasViewport(page, { zoom }).heightCssPx;
    }
    const gap = Math.max(0, viewer.scrollHeight - total) / pages.length;
    viewer.scrollTop = top + gap * (index + 0.5);
  }

  // Re-entrancy guard: suppresses local-navigation & capture callbacks while applying remote presentation ops.
  let applying = 0;
  let viewerInteracted = false;
  let suppressLocalUntil = 0;
  const isSuppressed = () => applying > 0 || Date.now() < suppressLocalUntil;

  /** Watches the Doc main canvas viewport scroll, retrying briefly until the render engine attaches. */
  function watchDocScroll(onScroll: (x: number, y: number) => void): () => void {
    let disposed = false;
    let unsub: { unsubscribe(): void } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const attach = () => {
      if (disposed) return;
      try {
        const render = injector.get(IRenderManagerService).getRenderUnitById(unitId);
        const viewport = render?.scene.getViewport("viewMain");
        if (viewport) {
          unsub = viewport.onScrollAfter$.subscribeEvent((param: { viewportScrollX?: number; viewportScrollY?: number }) => {
            if (isSuppressed()) return;
            const x = Math.max(0, Math.round(param.viewportScrollX ?? viewport.viewportScrollX ?? 0));
            const y = Math.max(0, Math.round(param.viewportScrollY ?? viewport.viewportScrollY ?? 0));
            onScroll(x, y);
          });
          return;
        }
      } catch {
        // Render unit not ready yet.
      }
      if (++attempts < 30) timer = setTimeout(attach, 150);
    };
    attach();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      unsub?.unsubscribe();
    };
  }

  /** Watches PDF active page changes via IPdfEditorRuntimeService. */
  function watchPdfPage(onPage: (pageId: string) => void): () => void {
    if (!pdfRuntime) return () => {};
    let lastPage = pdfRuntime.getState(unitId)?.ephemeral.viewport?.activePageId;
    const subscription = pdfRuntime.changed$.subscribe((event) => {
      if (event.unitId !== unitId) return;
      const active = event.state?.ephemeral.viewport?.activePageId;
      if (!active || active === lastPage) return;
      lastPage = active;
      if (!isSuppressed()) onPage(active);
    });
    return () => subscription.unsubscribe();
  }

  const readDeckState = (): PresentationDeckState => {
    const model = instanceService.getUnit(unitId, UniverInstanceType.UNIVER_SLIDE) as unknown as SlideModelLike | undefined;
    const playing = Boolean(player?.getSnapshot().active);
    const pages = (model?.pageManager?.getSlides() ?? []).filter(page => !playing || !page.getData().skipped);
    const activeId = model?.pageManager?.getActiveSlide()?.getId();
    const slides: PresentationSlideInfo[] = pages.map((page, index) => {
      const data = page.getData();
      return {
        id: page.getId(),
        index,
        title: data.title?.trim() || "",
        speakerNotes: role === "presenter" ? data.speakerNotes?.trim() || "" : "",
      };
    });
    const activeIndex = activeId ? slides.findIndex((slide) => slide.id === activeId) : -1;
    return { slides, activeId, activeIndex, playing };
  };

  async function apply(operations: PresentationViewOperation[]): Promise<void> {
    if (!operations.length) return;
    viewerInteracted = false;
    applying++;
    try {
      for (const op of operations) {
        const checked = validatePresentationOperation(kind, unitId, op);
        if (!checked.ok) continue;
        const { id, params } = checked.operation;
        if (player && id === "slide.operation.presentation.go-to-slide") {
          const slideId = params.slideId as string;
          const state = player.getSnapshot();
          if (!state.active) player.start({ unitId, startSlideId: slideId });
          else if (state.currentSlideId !== slideId) player.syncToSlide(slideId);
          continue;
        }
        if (id === "slide.operation.set-active-slide" && player?.getSnapshot().active) player.stop();
        if (id === "doc.operation.set-scroll") {
          suppressLocalUntil = Date.now() + 200;
          try {
            const render = injector.get(IRenderManagerService).getRenderUnitById(unitId);
            const viewport = render?.scene.getViewport("viewMain");
            viewport?.scrollToViewportPos({
              viewportScrollX: params.scrollX as number,
              viewportScrollY: params.scrollY as number,
            });
          } catch {
            // Render engine may not be ready yet.
          }
          continue;
        }
        if (id === "pdf.operation.set-page") {
          suppressLocalUntil = Date.now() + 200;
          showPdfPage(params.pageId as string);
          continue;
        }
        if (commandService.hasCommand(id)) {
          await commandService.executeCommand(id, params, { fromCollab: true, onlyLocal: true });
        }
      }
    } finally {
      applying--;
    }
  }

  const bridge: PresentationBridge = {
    memberId() {
      return collabSession?.getMemberID() ?? undefined;
    },
    capture(throttleMs, onOperation) {
      const throttle = createOperationThrottle(throttleMs, onOperation);
      // Playback selects its page synchronously before publishing the new playback state.
      // Capture that state once, including native clicks, keyboard navigation and Escape.
      let disposed = false;
      let previous = player?.getSnapshot();
      const playSub = player?.state$.subscribe(state => {
        const changed = previous?.active !== state.active || previous?.currentSlideId !== state.currentSlideId;
        previous = state;
        if (!changed || applying) return;
        for (const op of bridge.currentView()) throttle.push(op);
      });
      const commandSub = commandService.onCommandExecuted((command: Readonly<ICommandInfo>, options?: IExecutionOptions) => {
        if (options?.fromCollab || applying > 0 || command.type !== CommandType.OPERATION) return;
        if (player && (command.id === "slide.operation.presentation.go-to-slide" || command.id === "slide.operation.set-active-slide")) {
          if (command.id === "slide.operation.set-active-slide") queueMicrotask(() => {
            if (!disposed && !player.getSnapshot().active && !applying) {
              for (const op of bridge.currentView()) throttle.push(op);
            }
          });
          return;
        }
        const op = normalizeCapturedOperation(kind, unitId, command.id, command.params);
        if (op) throttle.push(op);
      });
      const stopDoc = kind === "doc" || kind === "smartdoc"
        ? watchDocScroll((scrollX, scrollY) => {
          const op = normalizeCapturedOperation(kind, unitId, "doc.operation.set-scroll", { unitId, scrollX, scrollY });
          if (op) throttle.push(op);
        })
        : undefined;
      const stopPdf = kind === "pdf"
        ? watchPdfPage((pageId) => {
          const op = normalizeCapturedOperation(kind, unitId, "pdf.operation.set-page", { unitId, pageId });
          if (op) throttle.push(op);
        })
        : undefined;
      return () => {
        commandSub.dispose();
        stopDoc?.();
        stopPdf?.();
        disposed = true;
        playSub?.unsubscribe();
        throttle.dispose();
      };
    },
    listen(onOperations) {
      let disposed = false;
      let subscription: { unsubscribe(): void } | undefined;
      void sessionReady.then((session) => {
        if (disposed || !session) return;
        subscription = session.event$.subscribe((event) => {
          if (event.eventID !== CollaborationEvent.LIVESHARE_OPERATION) return;
          const ops = parseLiveShareOperations(kind, unitId, (event as { data?: ILiveShareOperation }).data);
          if (ops.length) onOperations(ops);
        });
      });
      return () => {
        disposed = true;
        subscription?.unsubscribe();
      };
    },
    apply,
    onLocalNavigation(listener) {
      // Layout and remote navigation can both emit local selection or scroll events.
      // A fresh gesture also ends suppression immediately, even during a remote scroll.
      const inputs = ["pointerdown", "wheel", "keydown", "click"];
      const interact = () => {
        viewerInteracted = true;
        suppressLocalUntil = 0;
      };
      for (const input of inputs) container.addEventListener(input, interact, { capture: true, passive: true });
      const navigate = () => {
        if (!viewerInteracted) return;
        viewerInteracted = false;
        listener();
      };
      const commandSub = commandService.onCommandExecuted((command: Readonly<ICommandInfo>, options?: IExecutionOptions) => {
        if (options?.fromCollab || applying > 0) return;
        if (shouldDetachFollower(kind, unitId, command, options)) navigate();
      });
      const stopDoc = kind === "doc" || kind === "smartdoc" ? watchDocScroll(navigate) : undefined;
      const stopPdf = kind === "pdf" ? watchPdfPage(navigate) : undefined;
      const onViewerScroll = (event: Event) => {
        if (!isSuppressed() && event.target instanceof Element && event.target.matches(viewerSelector)) navigate();
      };
      if (stopPdf) container.addEventListener("scroll", onViewerScroll, true);
      return () => {
        commandSub.dispose();
        stopDoc?.();
        stopPdf?.();
        for (const input of inputs) container.removeEventListener(input, interact, true);
        if (stopPdf) container.removeEventListener("scroll", onViewerScroll, true);
      };
    },
    currentView() {
      const ops: PresentationViewOperation[] = [];
      if (kind === "slide") {
        const activeId = readDeckState().activeId;
        if (activeId) {
          ops.push(player?.getSnapshot().active
            ? { id: "slide.operation.presentation.go-to-slide", params: { slideId: activeId } }
            : { id: "slide.operation.set-active-slide", params: { unitId, subUnitId: activeId } });
        }
      } else if (kind === "sheet") {
        const workbook = instanceService.getUnit(unitId, UniverInstanceType.UNIVER_SHEET) as unknown as WorkbookLike | undefined;
        const sheetId = workbook?.getActiveSheet?.()?.getSheetId();
        if (sheetId) {
          ops.push({ id: "sheet.operation.set-worksheet-active", params: { unitId, subUnitId: sheetId } });
        }
      } else if (kind === "pdf") {
        const pageId = pdfRuntime?.getState(unitId)?.ephemeral.viewport?.activePageId;
        if (pageId) {
          ops.push({ id: "pdf.operation.set-page", params: { unitId, pageId } });
        }
      }
      return ops;
    },
    ...(player ? {
      deck: {
        Preview: role === "presenter" ? playback?.Preview : undefined,
        play: () => player.start({ unitId }),
        stop: () => player.stop(),
        state: readDeckState,
        subscribe(listener) {
          const playSub = player.state$.subscribe(() => listener(readDeckState()));
          // The playback canvas is separate from the editor. Invalidate it locally
          // without selecting the slide again or publishing a navigation operation.
          const themeSub = injector.get(ThemeService).darkMode$.subscribe(() => {
            if (!player.getSnapshot().active) return;
            for (const render of injector.get(IRenderManagerService).getRenderAll().values()) {
              render.scene.makeDirty(true);
            }
          });
          const sub = commandService.onCommandExecuted((command: Readonly<ICommandInfo>) => {
            if (
              command.id === "slide.operation.set-active-slide"
              || command.id.startsWith("slide.mutation.")
              || command.id.startsWith("slide.command.")
            ) {
              listener(readDeckState());
            }
          });
          return () => { themeSub.unsubscribe(); playSub.unsubscribe(); sub.dispose(); };
        },
        async goTo(slideId: string) {
          if (player.getSnapshot().active) player.goToSlide(slideId);
          else if (commandService.hasCommand("slide.operation.set-active-slide")) {
            await commandService.executeCommand("slide.operation.set-active-slide", { unitId, subUnitId: slideId });
          }
        },
        async next() {
          const { slides, activeIndex } = readDeckState();
          const target = slides[activeIndex + 1];
          if (target) await bridge.deck!.goTo(target.id);
        },
        async previous() {
          const { slides, activeIndex } = readDeckState();
          const target = slides[activeIndex - 1];
          if (target) await bridge.deck!.goTo(target.id);
        },
      },
    } : {}),
  };

  return bridge;
}
