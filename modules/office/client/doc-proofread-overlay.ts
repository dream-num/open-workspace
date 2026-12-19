import { CommandType, ICommandService, IUniverInstanceService, UniverInstanceType, type DocumentDataModel, type Injector } from "@univerjs/core";
import { DocSkeletonManagerService } from "@univerjs/docs";
import {
  DocBackScrollRenderController,
  NodePositionConvertToCursor,
  TEXT_RANGE_LAYER_INDEX,
  findDocRangeNodePositions,
  getTextRangeFromCharIndex,
  type TextRange,
} from "@univerjs/docs-ui";
import { IRenderManagerService, Path, type Documents } from "@univerjs/engine-render";

export type ProofreadCategory = "grammar" | "spelling" | "punctuation" | "clarity";

export interface ProofreadDecorationItem {
  id: string;
  category: ProofreadCategory;
  original: string;
}

const SPELLING_WAVE_COLOR = "#d93025";
const GRAMMAR_WAVE_COLOR = "#1a73e8";
const SPELLING_ACTIVE_FILL = "rgba(217, 48, 37, 0.14)";
const GRAMMAR_ACTIVE_FILL = "rgba(26, 115, 232, 0.14)";
const WAVE_HALF_PERIOD = 2.6;
const WAVE_AMPLITUDE = 1.4;
const WAVE_HEIGHT = WAVE_AMPLITUDE * 2;

/** Builds a smooth quadratic-Bezier SVG wavy underline path spanning `width` pixels. */
export function buildWavePathData(width: number): string {
  // Span at least two half-waves so the path always touches both y=0 and y=WAVE_HEIGHT for exact Path bounding-box scaling.
  const safeWidth = Math.max(WAVE_HALF_PERIOD * 2, width);
  const yMid = WAVE_AMPLITUDE;
  let d = `M 0 ${yMid}`;
  let x = 0;
  let sign = -1;
  while (x < safeWidth) {
    const next = Math.min(x + WAVE_HALF_PERIOD, safeWidth);
    const cx = (x + next) / 2;
    const cy = yMid + sign * WAVE_AMPLITUDE;
    d += ` Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${next.toFixed(1)} ${yMid}`;
    x = next;
    sign = -sign;
  }
  return d;
}

/**
 * Resolves exact UTF-16 `[startOffset, endOffset)` ranges in the document's `dataStream` for each suggestion,
 * advancing sequentially so duplicate words map to distinct occurrences in reading order.
 */
export function locateProofreadRanges<T extends { id: string; category: ProofreadCategory; original: string }>(
  dataStream: string,
  suggestions: readonly T[],
): (T & { startOffset?: number; endOffset?: number })[] {
  let cursor = 0;
  return suggestions.map((item) => {
    const needle = item.original;
    if (!needle) return { ...item };
    let index = dataStream.indexOf(needle, cursor);
    if (index < 0) index = dataStream.indexOf(needle);
    if (index < 0) return { ...item };
    cursor = index + needle.length;
    return { ...item, startOffset: index, endOffset: index + needle.length };
  });
}

export interface DocProofreadRenderer {
  /** Reads the live plain document `dataStream` from the mounted Univer Docs unit. */
  readDataStream(): string;
  /** Draws red (spelling) / blue (grammar, punctuation, clarity) wavy underlines and highlights the active item. */
  render(items: readonly ProofreadDecorationItem[], activeId: string | undefined): void;
  /** Smoothly scrolls the Univer Docs canvas to bring the given suggestion's live character range into view. */
  scrollToItem(id: string): void;
  /** Removes all proofread canvas overlays without modifying the document snapshot or undo stack. */
  clear(): void;
  /** Permanently releases subscriptions and overlays when the document unmounts. */
  dispose(): void;
}

/**
 * Pure rendering-layer overlay controller for Docs proofreading: draws red/blue wavy underlines using Univer's
 * public `findDocRangeNodePositions` + `NodePositionConvertToCursor` + `Path` on `TEXT_RANGE_LAYER_INDEX`,
 * highlights the focused suggestion via `getTextRangeFromCharIndex`, and scrolls via `DocBackScrollRenderController`.
 * Re-locates every suggestion against the live `dataStream` on each paint so collaborative edits and manual typing
 * while the non-modal review panel is open never leave stale underlines.
 */
export function createDocProofreadRenderer(unitId: string, injector: Injector): DocProofreadRenderer {
  let wavePaths: Path[] = [];
  let activeHighlights: TextRange[] = [];
  let currentItems: readonly ProofreadDecorationItem[] = [];
  let currentActiveId: string | undefined;
  let skeletonSub: { unsubscribe(): void } | undefined;
  let commandSub: { dispose(): void } | undefined;
  let pendingFrame: number | undefined;

  function readDataStream(): string {
    const instanceService = injector.get(IUniverInstanceService);
    const model = instanceService.getUnit<DocumentDataModel>(unitId, UniverInstanceType.UNIVER_DOC);
    return model?.getBody()?.dataStream ?? "";
  }

  function cancelScheduledPaint() {
    if (pendingFrame !== undefined) {
      cancelAnimationFrame(pendingFrame);
      pendingFrame = undefined;
    }
  }

  function schedulePaint() {
    if (!currentItems.length || pendingFrame !== undefined) return;
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = undefined;
      if (currentItems.length) paint();
    });
  }

  function disposeShapes() {
    for (const path of wavePaths) path.dispose();
    wavePaths = [];
    for (const range of activeHighlights) range.dispose();
    activeHighlights = [];
  }

  function paint() {
    disposeShapes();
    if (!currentItems.length) return;
    const renderManager = injector.get(IRenderManagerService);
    const renderUnit = renderManager.getRenderUnitById(unitId);
    if (!renderUnit) return;
    const skeletonManager = renderUnit.with(DocSkeletonManagerService);
    const skeleton = skeletonManager?.getSkeleton();
    const document = renderUnit.mainComponent as Documents | undefined;
    if (!skeleton || !document) return;

    const offsetConfig = document.getOffsetConfig();
    const { docsLeft, docsTop } = offsetConfig;
    const converter = new NodePositionConvertToCursor(offsetConfig, skeleton);
    const located = locateProofreadRanges(readDataStream(), currentItems);

    for (const item of located) {
      if (item.startOffset === undefined || item.endOffset === undefined || item.endOffset <= item.startOffset) continue;
      const isSpelling = item.category === "spelling";
      const isActive = item.id === currentActiveId;
      const strokeColor = isSpelling ? SPELLING_WAVE_COLOR : GRAMMAR_WAVE_COLOR;

      // 1. Draw subtle tinted highlight behind the currently focused suggestion (same API as DocsFindModel).
      if (isActive) {
        try {
          const highlight = getTextRangeFromCharIndex(
            item.startOffset,
            item.endOffset,
            renderUnit.scene,
            document,
            skeleton,
            {
              strokeWidth: 0,
              stroke: "rgba(0,0,0,0)",
              strokeActive: "rgba(0,0,0,0)",
              fill: isSpelling ? SPELLING_ACTIVE_FILL : GRAMMAR_ACTIVE_FILL,
            },
            "",
            -1,
          );
          if (highlight) activeHighlights.push(highlight);
        } catch {
          // Layout may still be settling; ignore transient highlight misses.
        }
      }

      // 2. Draw crisp wavy underline under every wrapped line segment of this character range.
      try {
        const positions = findDocRangeNodePositions(skeleton, item.startOffset, Math.max(item.startOffset, item.endOffset - 1), "", -1);
        if (!positions) continue;
        const { contentBoxPointGroup } = converter.getRangePointData(positions.startPosition, positions.endPosition);
        contentBoxPointGroup.forEach((polygon, lineIdx) => {
          if (!polygon.length) return;
          let minX = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const pt of polygon) {
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y > maxY) maxY = pt.y;
          }
          const width = maxX - minX;
          if (!Number.isFinite(width) || width <= 1) return;
          const waveWidth = Math.max(WAVE_HALF_PERIOD * 2, width);
          const wave = new Path(`__OwProofreadWave__${item.id}_${lineIdx}`, {
            data: buildWavePathData(waveWidth),
            left: minX + docsLeft,
            top: maxY + docsTop - 1,
            width: waveWidth,
            height: WAVE_HEIGHT,
            stroke: strokeColor,
            strokeWidth: isActive ? 1.8 : 1.4,
            fill: "",
            evented: false,
            debounceParentDirty: false,
          });
          renderUnit.scene.addObject(wave, TEXT_RANGE_LAYER_INDEX);
          wavePaths.push(wave);
        });
      } catch {
        // Ignore transient skeleton position errors while typing.
      }
    }
    renderUnit.scene.makeDirty();
  }

  function ensureSubscriptions() {
    if (!skeletonSub) {
      const renderUnit = injector.get(IRenderManagerService).getRenderUnitById(unitId);
      const skeletonManager = renderUnit?.with(DocSkeletonManagerService);
      if (skeletonManager?.currentSkeleton$) {
        skeletonSub = skeletonManager.currentSkeleton$.subscribe(() => {
          schedulePaint();
        });
      }
    }
    if (!commandSub) {
      try {
        const commandService = injector.get(ICommandService);
        commandSub = commandService.onCommandExecuted((command) => {
          if (command.type !== CommandType.MUTATION || !currentItems.length) return;
          const params = command.params as { unitId?: string } | undefined;
          if (params?.unitId && params.unitId !== unitId) return;
          schedulePaint();
        });
      } catch {
        // Ignore if command service is unavailable while unit is disposing.
      }
    }
  }

  return {
    readDataStream,
    render(items, activeId) {
      currentItems = items;
      currentActiveId = activeId;
      ensureSubscriptions();
      paint();
    },
    scrollToItem(id) {
      try {
        const match = locateProofreadRanges(readDataStream(), currentItems).find((item) => item.id === id);
        if (!match || match.startOffset === undefined || match.endOffset === undefined) return;
        const renderUnit = injector.get(IRenderManagerService).getRenderUnitById(unitId);
        renderUnit?.with(DocBackScrollRenderController)?.scrollToRange({
          startOffset: match.startOffset,
          endOffset: match.endOffset,
          collapsed: false,
        });
      } catch {
        // Ignore if scroll controller is unavailable while unit is disposing.
      }
    },
    clear() {
      currentItems = [];
      currentActiveId = undefined;
      cancelScheduledPaint();
      disposeShapes();
      injector.get(IRenderManagerService).getRenderUnitById(unitId)?.scene.makeDirty();
    },
    dispose() {
      this.clear();
      skeletonSub?.unsubscribe();
      skeletonSub = undefined;
      commandSub?.dispose();
      commandSub = undefined;
    },
  };
}
