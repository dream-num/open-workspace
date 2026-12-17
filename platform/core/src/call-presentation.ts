import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Presenting a workspace file in a call and following via Univer operations (MA4; requirements-agent-host,
 * AGH-130 to AGH-135; docs/design/agent-host.md, section 15; issue #1017).
 *
 * - Who presents is Meet's state on the call: one presenter per call, carrying the file, presenter, start time
 *   and latest absolute view state for late joiners and re-syncs.
 * - The presenter's view moves go through the server (`meet.present.view`), which validates the sender, the
 *   per-editor whitelist (OPERATION only, never mutations), strict parameter schemas, byte size and rate limit,
 *   updates the latest absolute view state, and broadcasts a trusted `liveshare.operation` unit event through
 *   the Univer collaboration endpoint.
 * - Presenting grants no persistent Drive access (AGH-131): a participant who cannot normally open the file gets
 *   a presentation-bound view-only grant while the presentation runs and is evicted immediately when it ends or
 *   when they leave the call.
 */

/** Workspace file kinds that can be presented in a call and followed through editor operations (AGH-130). */
export const presentableKinds = ["slide", "sheet", "doc", "smartdoc", "pdf"] as const;
export type PresentableKind = (typeof presentableKinds)[number];

export const isPresentableKind = (kind: string): kind is PresentableKind =>
  (presentableKinds as readonly string[]).includes(kind);

/**
 * Presentation limits and defaults.
 * `throttleMs` matches Univer's `SAME_OPERATION_SHARE_INTERVAL` (200 ms) and is exposed as a workspace setting.
 */
export const PRESENTATION_DEFAULTS = {
  /** Minimum interval between outbound updates for the same operation id, in milliseconds. */
  throttleMs: 200,
  /** Maximum serialized JSON byte length of a single view operation payload. */
  maxOperationBytes: 4096,
  /** Maximum view operations accepted per presentation per second (sustained). */
  rateLimitPerSecond: 20,
  /** Burst allowance on top of the per-second rate limit for multi-operation transitions (e.g. sheet + scroll). */
  rateLimitBurst: 30,
  /** Bounds for zoom ratios across Univer editors. */
  minZoomRatio: 0.1,
  maxZoomRatio: 10,
  /** Bounds for canvas/viewport coordinates and offsets. */
  maxCoordinate: 1_000_000,
  /** Bounds for sheet row/column indices. */
  maxSheetRow: 1_048_576,
  maxSheetColumn: 16_384,
} as const;

/** Exact Univer 1.6.0 OPERATION ids allowed on the presentation view channel, grouped by editor kind. */
export const PRESENTATION_OPERATIONS = {
  slide: [
    "slide.operation.set-active-slide",
    "slide.operation.set-zoom-ratio",
    "slides-ui.operation.set-pointer",
    "slide.operation.presentation.go-to-slide",
  ],
  sheet: [
    "sheet.operation.set-worksheet-active",
    "sheet.operation.set-scroll",
    "sheet.operation.set-zoom-ratio",
    "sheet.operation.scroll-to-range",
  ],
  doc: [
    "doc.operation.set-zoom-ratio",
    "doc.operation.set-scroll",
  ],
  smartdoc: [
    "doc.operation.set-zoom-ratio",
    "doc.operation.set-scroll",
  ],
  pdf: [
    "pdf.operation.set-zoom-ratio",
    "pdf.operation.set-page",
  ],
} as const satisfies Record<PresentableKind, readonly string[]>;

export type PresentationOperationId = (typeof PRESENTATION_OPERATIONS)[PresentableKind][number];

/** One validated absolute view operation sent by the presenter. */
export interface PresentationViewOperation {
  id: string;
  params: Record<string, unknown>;
}

/** Latest absolute view state of an active presentation, keyed by operation id for late joiners and re-sync. */
export interface PresentationViewState {
  operations: Record<string, PresentationViewOperation>;
  revision: number;
  updatedAt: number;
}

/** Where the spoken narration text for a slide or page came from (AGH-133, HAT-39). */
export const presentationNarrationSources = ["notes", "script", "generated"] as const;
export type PresentationNarrationSource = (typeof presentationNarrationSources)[number];

/** Why a slide/page narration stopped or yielded (AGH-122, AGH-133, AGH-175). */
export const presentationNarrationEnds = [
  "completed",
  "barge_in",
  "held",
  "stopped",
  "slide_changed",
  "presentation_stopped",
] as const;
export type PresentationNarrationEnd = (typeof presentationNarrationEnds)[number];

/** Match an explicit lecture request from a wake-name turn. A match only seeds the host's picker. */
export function lectureFileTitle(prompt: string): string | undefined {
  const words = prompt.normalize("NFKC").trim().replace(/[.!?\u3002]+$/u, "").trim();
  if (!words || words.length > 320) return;
  const match = /^(?:please\s+)?(?:open|present)\s+(.+?)\s+and\s+(?:start (?:the |an )?(?:ai )?lecture|give (?:the |a )?(?:ai )?presentation)$/iu.exec(words)
    ?? /^(?:please\s+)?(?:start (?:the |an )?(?:ai )?lecture (?:on|from|with)|present)\s+(.+)$/iu.exec(words)
    ?? /^(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u6253\u5f00|\u9009\u62e9)\s*(.+?)[, \u3001]*(?:\u5e76|\u7136\u540e)?(?:\u5f00\u59cb|\u8fdb\u884c)?\s*(?:ai\s*)?\u6f14\u8bb2$/iu.exec(words)
    ?? /^(?:\u8bf7)?(?:\u5e2e\u6211)?(?:\u8bb2\u89e3|\u6f14\u793a)\s*(\u300a.+\u300b)$/u.exec(words);
  const title = match?.[1].trim().replace(/^["\u201c\u300a]|["\u201d\u300b]$/gu, "").trim();
  return title && title.length <= 256 ? title : undefined;
}

/** Live spoken narration status carried on `CallPresentation.narration` (never contains private notes or speech text). */
export interface PresentationNarrationState {
  active: boolean;
  /** Continuous presentation mode, with a server-side sentence checkpoint. */
  lecture?: "playing" | "paused";
  pageId?: string;
  pageNumber?: number;
  totalPages?: number;
  source?: PresentationNarrationSource;
  utterance?: string;
  ended?: PresentationNarrationEnd;
  updatedAt: number;
}

/** Effective follower rights for a presented file (MP1; AGH-136, AGH-137). */
export interface PresentationEffectiveRights {
  access: "own" | "temporary";
  role: "manager" | "editor" | "commenter" | "viewer";
  canEdit: boolean;
  canComment: boolean;
  canCopy: boolean;
  canPrint: boolean;
  canDownload: boolean;
  canViewHistory: boolean;
  viewOnlyReason?: "presenter" | "organization" | "temporary";
}

/** The active file presentation of a call, carried on `CallView.presenting` and `meet.present.get`. */
export interface CallPresentation {
  file: { id: string; name: string; kind: PresentableKind };
  presenter: { participant: string; user: string; name: string; kind?: "person" | "agent" };
  since: number;
  viewOnly?: boolean;
  view?: PresentationViewState;
  narration?: PresentationNarrationState;
}

/** Returns the active slide, sheet, or PDF page id tracked in `view`, when present. */
export function activePresentationPageId(kind: PresentableKind, view: PresentationViewState | undefined): string | undefined {
  if (!view) return undefined;
  if (kind === "slide") {
    const goTo = view.operations["slide.operation.presentation.go-to-slide"]?.params.slideId;
    if (typeof goTo === "string" && goTo) return goTo;
    const active = view.operations["slide.operation.set-active-slide"]?.params.subUnitId;
    return typeof active === "string" && active ? active : undefined;
  }
  if (kind === "sheet") {
    const active = view.operations["sheet.operation.set-worksheet-active"]?.params.subUnitId;
    return typeof active === "string" && active ? active : undefined;
  }
  if (kind === "pdf") {
    const active = view.operations["pdf.operation.set-page"]?.params.pageId;
    return typeof active === "string" && active ? active : undefined;
  }
  return undefined;
}

/** Builds the whitelisted absolute Univer view operation that navigates to `pageId`, or undefined for single-body docs. */
export function navigationOperationForPage(
  kind: PresentableKind,
  fileId: string,
  pageId: string,
): PresentationViewOperation | undefined {
  if (kind === "slide") return { id: "slide.operation.set-active-slide", params: { unitId: fileId, subUnitId: pageId } };
  if (kind === "sheet") return { id: "sheet.operation.set-worksheet-active", params: { unitId: fileId, subUnitId: pageId } };
  if (kind === "pdf") return { id: "pdf.operation.set-page", params: { unitId: fileId, pageId } };
  return undefined;
}

/** Extracts the target page/slide/sheet id from a page-switching view operation, or undefined for zoom/scroll/pointer ops. */
export function pageSwitchTarget(operation: PresentationViewOperation): string | undefined {
  if (operation.id === "slide.operation.set-active-slide" && typeof operation.params.subUnitId === "string") return operation.params.subUnitId;
  if (operation.id === "slide.operation.presentation.go-to-slide" && typeof operation.params.slideId === "string") return operation.params.slideId;
  if (operation.id === "sheet.operation.set-worksheet-active" && typeof operation.params.subUnitId === "string") return operation.params.subUnitId;
  if (operation.id === "pdf.operation.set-page" && typeof operation.params.pageId === "string") return operation.params.pageId;
  return undefined;
}

/** Deterministic replay order so active slide/sheet applies before scroll, zoom or pointer. */
const REPLAY_ORDER: Record<string, number> = {
  "slide.operation.set-active-slide": 10,
  "slide.operation.presentation.go-to-slide": 15,
  "slide.operation.set-zoom-ratio": 20,
  "slides-ui.operation.set-pointer": 30,
  "sheet.operation.set-worksheet-active": 10,
  "sheet.operation.set-zoom-ratio": 20,
  "sheet.operation.set-scroll": 30,
  "sheet.operation.scroll-to-range": 35,
  "doc.operation.set-zoom-ratio": 20,
  "doc.operation.set-scroll": 30,
  "pdf.operation.set-page": 10,
  "pdf.operation.set-zoom-ratio": 20,
};

/** Returns a presentation's cached view operations ordered for deterministic replay (active page/sheet first). */
export function orderedPresentationOperations(view: PresentationViewState | undefined): PresentationViewOperation[] {
  if (!view) return [];
  return Object.values(view.operations).sort((a, b) => (REPLAY_ORDER[a.id] ?? 50) - (REPLAY_ORDER[b.id] ?? 50));
}

/** Applies a validated view operation to the latest presentation view state. */
export function applyPresentationOperation(
  current: PresentationViewState | undefined,
  operation: PresentationViewOperation,
  at: number,
): PresentationViewState {
  const operations: Record<string, PresentationViewOperation> = { ...(current?.operations ?? {}) };
  operations[operation.id] = operation;

  // Switching the active slide invalidates any pointer left on another slide, and keeps active-slide / go-to-slide aligned.
  if (operation.id === "slide.operation.set-active-slide") {
    const nextSlide = operation.params.subUnitId as string;
    delete operations["slide.operation.presentation.go-to-slide"];
    const pointer = operations["slides-ui.operation.set-pointer"];
    if (pointer && pointer.params.subUnitId !== nextSlide) delete operations["slides-ui.operation.set-pointer"];
  } else if (operation.id === "slide.operation.presentation.go-to-slide") {
    const nextSlide = operation.params.slideId as string;
    delete operations["slide.operation.set-active-slide"];
    const pointer = operations["slides-ui.operation.set-pointer"];
    if (pointer && pointer.params.subUnitId !== nextSlide) delete operations["slides-ui.operation.set-pointer"];
  } else if (operation.id === "sheet.operation.set-worksheet-active") {
    const nextSheet = operation.params.subUnitId as string;
    const scroll = operations["sheet.operation.set-scroll"];
    if (scroll && scroll.params.sheetId !== nextSheet) delete operations["sheet.operation.set-scroll"];
    delete operations["sheet.operation.scroll-to-range"];
  } else if (operation.id === "sheet.operation.set-scroll") {
    delete operations["sheet.operation.scroll-to-range"];
  }

  return { operations, revision: (current?.revision ?? 0) + 1, updatedAt: at };
}

/* ---- Strict per-operation validation ---- */

export type ValidationResult =
  | { ok: true; operation: PresentationViewOperation }
  | { ok: false; reason: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnlyKeys = (obj: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(obj).every((key) => allowed.includes(key));

const validIdString = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max;

const finiteNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

const boundedInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/**
 * Strictly validates a view operation for a presented file:
 * 1. Operation id is on the editor kind's whitelist (OPERATION only, never mutations);
 * 2. Serialized size fits within `PRESENTATION_DEFAULTS.maxOperationBytes`;
 * 3. Every parameter matches the operation's exact schema, no unknown keys, and `unitId` matches `fileId`.
 */
export function validatePresentationOperation(
  kind: PresentableKind,
  fileId: string,
  input: unknown,
): ValidationResult {
  if (!isPlainObject(input)) return { ok: false, reason: "A presentation view operation must be an object." };
  if (!hasOnlyKeys(input, ["id", "params"])) return { ok: false, reason: "A presentation view operation may only contain id and params." };
  const { id, params } = input;
  if (typeof id !== "string" || !(PRESENTATION_OPERATIONS[kind] as readonly string[]).includes(id)) {
    return { ok: false, reason: `Operation "${String(id)}" is not allowed for presenting a ${kind} file.` };
  }
  if (!isPlainObject(params)) return { ok: false, reason: `Operation "${id}" requires a params object.` };

  let serialized: string;
  try {
    serialized = JSON.stringify({ id, params });
  } catch {
    return { ok: false, reason: "Operation params must be JSON-serializable." };
  }
  if (new TextEncoder().encode(serialized).byteLength > PRESENTATION_DEFAULTS.maxOperationBytes) {
    return { ok: false, reason: `Operation payload exceeds the ${PRESENTATION_DEFAULTS.maxOperationBytes}-byte limit.` };
  }

  const { minZoomRatio, maxZoomRatio, maxCoordinate, maxSheetRow, maxSheetColumn } = PRESENTATION_DEFAULTS;
  const requireUnitId = (value: unknown): value is string => value === fileId;

  switch (id as PresentationOperationId) {
    case "slide.operation.set-active-slide": {
      if (!hasOnlyKeys(params, ["unitId", "subUnitId"])) return { ok: false, reason: "Unexpected parameter in set-active-slide." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.subUnitId)) return { ok: false, reason: "subUnitId must be a non-empty slide id." };
      return { ok: true, operation: { id, params: { unitId: params.unitId, subUnitId: params.subUnitId } } };
    }
    case "slide.operation.set-zoom-ratio": {
      if (!hasOnlyKeys(params, ["unitId", "zoomRatio"])) return { ok: false, reason: "Unexpected parameter in slide set-zoom-ratio." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!finiteNumber(params.zoomRatio, minZoomRatio, maxZoomRatio)) return { ok: false, reason: "zoomRatio is out of range." };
      return { ok: true, operation: { id, params: { unitId: params.unitId, zoomRatio: params.zoomRatio } } };
    }
    case "slides-ui.operation.set-pointer": {
      if (!hasOnlyKeys(params, ["unitId", "subUnitId", "pointer"])) return { ok: false, reason: "Unexpected parameter in set-pointer." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.subUnitId)) return { ok: false, reason: "subUnitId must be a non-empty slide id." };
      const pointer = params.pointer;
      if (pointer === null) {
        return { ok: true, operation: { id, params: { unitId: params.unitId, subUnitId: params.subUnitId, pointer: null } } };
      }
      if (!isPlainObject(pointer) || !hasOnlyKeys(pointer, ["x", "y"])
        || !finiteNumber(pointer.x, -maxCoordinate, maxCoordinate)
        || !finiteNumber(pointer.y, -maxCoordinate, maxCoordinate)) {
        return { ok: false, reason: "pointer must be null or { x, y } with finite coordinates." };
      }
      return { ok: true, operation: { id, params: { unitId: params.unitId, subUnitId: params.subUnitId, pointer: { x: pointer.x, y: pointer.y } } } };
    }
    case "slide.operation.presentation.go-to-slide": {
      if (!hasOnlyKeys(params, ["slideId"])) return { ok: false, reason: "Unexpected parameter in go-to-slide." };
      if (!validIdString(params.slideId)) return { ok: false, reason: "slideId must be a non-empty string." };
      return { ok: true, operation: { id, params: { slideId: params.slideId } } };
    }
    case "sheet.operation.set-worksheet-active": {
      if (!hasOnlyKeys(params, ["unitId", "subUnitId"])) return { ok: false, reason: "Unexpected parameter in set-worksheet-active." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.subUnitId)) return { ok: false, reason: "subUnitId must be a non-empty sheet id." };
      return { ok: true, operation: { id, params: { unitId: params.unitId, subUnitId: params.subUnitId } } };
    }
    case "sheet.operation.set-scroll": {
      if (!hasOnlyKeys(params, ["unitId", "sheetId", "offsetX", "offsetY", "sheetViewStartRow", "sheetViewStartColumn", "duration", "screenRatioX", "screenRatioY"])) {
        return { ok: false, reason: "Unexpected parameter in sheet set-scroll." };
      }
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.sheetId)) return { ok: false, reason: "sheetId must be a non-empty string." };
      const offsetX = params.offsetX ?? 0;
      const offsetY = params.offsetY ?? 0;
      if (!finiteNumber(offsetX, -maxCoordinate, maxCoordinate) || !finiteNumber(offsetY, -maxCoordinate, maxCoordinate)) {
        return { ok: false, reason: "offsetX and offsetY must be finite numbers within bounds." };
      }
      if (!boundedInteger(params.sheetViewStartRow, 0, maxSheetRow) || !boundedInteger(params.sheetViewStartColumn, 0, maxSheetColumn)) {
        return { ok: false, reason: "sheetViewStartRow and sheetViewStartColumn must be valid non-negative integers." };
      }
      const normalized: Record<string, unknown> = {
        unitId: params.unitId,
        sheetId: params.sheetId,
        offsetX,
        offsetY,
        sheetViewStartRow: params.sheetViewStartRow,
        sheetViewStartColumn: params.sheetViewStartColumn,
      };
      if (params.duration !== undefined) {
        if (!finiteNumber(params.duration, 0, 5000)) return { ok: false, reason: "duration must be between 0 and 5000 ms." };
        normalized.duration = params.duration;
      }
      if (params.screenRatioX !== undefined) {
        if (!finiteNumber(params.screenRatioX, 0, 1)) return { ok: false, reason: "screenRatioX must be between 0 and 1." };
        normalized.screenRatioX = params.screenRatioX;
      }
      if (params.screenRatioY !== undefined) {
        if (!finiteNumber(params.screenRatioY, 0, 1)) return { ok: false, reason: "screenRatioY must be between 0 and 1." };
        normalized.screenRatioY = params.screenRatioY;
      }
      return { ok: true, operation: { id, params: normalized } };
    }
    case "sheet.operation.set-zoom-ratio": {
      if (!hasOnlyKeys(params, ["unitId", "subUnitId", "zoomRatio", "zoomToFit"])) return { ok: false, reason: "Unexpected parameter in sheet set-zoom-ratio." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.subUnitId)) return { ok: false, reason: "subUnitId must be a non-empty sheet id." };
      if (!finiteNumber(params.zoomRatio, minZoomRatio, maxZoomRatio)) return { ok: false, reason: "zoomRatio is out of range." };
      if (params.zoomToFit !== undefined && params.zoomToFit !== 0 && params.zoomToFit !== 1) {
        return { ok: false, reason: "zoomToFit must be 0 or 1." };
      }
      return {
        ok: true,
        operation: {
          id,
          params: {
            unitId: params.unitId,
            subUnitId: params.subUnitId,
            zoomRatio: params.zoomRatio,
            ...(params.zoomToFit !== undefined ? { zoomToFit: params.zoomToFit } : {}),
          },
        },
      };
    }
    case "sheet.operation.scroll-to-range": {
      if (!hasOnlyKeys(params, ["unitId", "range", "forceTop", "forceLeft"])) return { ok: false, reason: "Unexpected parameter in scroll-to-range." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      const range = params.range;
      if (!isPlainObject(range) || !hasOnlyKeys(range, ["startRow", "startColumn", "endRow", "endColumn"])
        || !boundedInteger(range.startRow, 0, maxSheetRow)
        || !boundedInteger(range.startColumn, 0, maxSheetColumn)
        || !boundedInteger(range.endRow, range.startRow, maxSheetRow)
        || !boundedInteger(range.endColumn, range.startColumn, maxSheetColumn)) {
        return { ok: false, reason: "range must contain valid startRow, startColumn, endRow and endColumn integers." };
      }
      if (params.forceTop !== undefined && typeof params.forceTop !== "boolean") return { ok: false, reason: "forceTop must be a boolean." };
      if (params.forceLeft !== undefined && typeof params.forceLeft !== "boolean") return { ok: false, reason: "forceLeft must be a boolean." };
      return {
        ok: true,
        operation: {
          id,
          params: {
            unitId: params.unitId,
            range: { startRow: range.startRow, startColumn: range.startColumn, endRow: range.endRow, endColumn: range.endColumn },
            ...(params.forceTop !== undefined ? { forceTop: params.forceTop } : {}),
            ...(params.forceLeft !== undefined ? { forceLeft: params.forceLeft } : {}),
          },
        },
      };
    }
    case "doc.operation.set-zoom-ratio": {
      if (!hasOnlyKeys(params, ["unitId", "zoomRatio"])) return { ok: false, reason: "Unexpected parameter in doc set-zoom-ratio." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!finiteNumber(params.zoomRatio, minZoomRatio, maxZoomRatio)) return { ok: false, reason: "zoomRatio is out of range." };
      return { ok: true, operation: { id, params: { unitId: params.unitId, zoomRatio: params.zoomRatio } } };
    }
    case "doc.operation.set-scroll": {
      if (!hasOnlyKeys(params, ["unitId", "scrollX", "scrollY"])) return { ok: false, reason: "Unexpected parameter in doc set-scroll." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!finiteNumber(params.scrollX, 0, maxCoordinate) || !finiteNumber(params.scrollY, 0, maxCoordinate)) {
        return { ok: false, reason: "scrollX and scrollY must be non-negative finite numbers within bounds." };
      }
      return { ok: true, operation: { id, params: { unitId: params.unitId, scrollX: params.scrollX, scrollY: params.scrollY } } };
    }
    case "pdf.operation.set-zoom-ratio": {
      if (!hasOnlyKeys(params, ["unitId", "zoomRatio"])) return { ok: false, reason: "Unexpected parameter in pdf set-zoom-ratio." };
      if (params.unitId !== undefined && !requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!finiteNumber(params.zoomRatio, minZoomRatio, maxZoomRatio)) return { ok: false, reason: "zoomRatio is out of range." };
      return { ok: true, operation: { id, params: { unitId: fileId, zoomRatio: params.zoomRatio } } };
    }
    case "pdf.operation.set-page": {
      if (!hasOnlyKeys(params, ["unitId", "pageId"])) return { ok: false, reason: "Unexpected parameter in pdf set-page." };
      if (!requireUnitId(params.unitId)) return { ok: false, reason: "unitId must match the presented file." };
      if (!validIdString(params.pageId)) return { ok: false, reason: "pageId must be a non-empty string." };
      return { ok: true, operation: { id, params: { unitId: params.unitId, pageId: params.pageId } } };
    }
  }
}

/* ---- Runtime JSON schemas ---- */

const id = { type: "string", minLength: 1, maxLength: 128 } as const;
const time = { type: "integer", minimum: 0 } as const;

export const presentationViewOperationSchema = {
  type: "object",
  required: ["id", "params"],
  additionalProperties: false,
  description: "A whitelisted Univer OPERATION with absolute view coordinates (never a mutation).",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128, description: "The whitelisted Univer operation id." },
    params: { type: "object", description: "The operation's parameters, validated strictly by the server." },
  },
} as const satisfies JsonSchema;

export const presentationViewStateSchema = {
  type: "object",
  required: ["operations", "revision", "updatedAt"],
  additionalProperties: false,
  properties: {
    operations: {
      type: "object",
      additionalProperties: presentationViewOperationSchema,
      description: "Latest absolute view operations keyed by operation id.",
    },
    revision: { type: "integer", minimum: 0 },
    updatedAt: time,
  },
} as const satisfies JsonSchema;

export const presentationNarrationStateSchema = {
  type: "object",
  required: ["active", "updatedAt"],
  additionalProperties: false,
  description: "Spoken narration status for an active call presentation (metadata only; never carries speaker notes or speech text).",
  properties: {
    active: { type: "boolean", description: "True while the hosting agent is actively narrating the presented slide or page." },
    pageId: id,
    pageNumber: { type: "integer", minimum: 1 },
    totalPages: { type: "integer", minimum: 1 },
    lecture: { enum: ["playing", "paused"], description: "Continuous presentation mode, if enabled." },
    source: { enum: [...presentationNarrationSources], description: "Whether narration came from speaker notes, a host script, or generated page content." },
    utterance: id,
    ended: { enum: [...presentationNarrationEnds], description: "Why the last narration ended or yielded." },
    updatedAt: time,
  },
} as const satisfies JsonSchema;

export const presentationEffectiveRightsSchema = {
  type: "object",
  required: ["access", "role", "canEdit", "canComment", "canCopy", "canPrint", "canDownload", "canViewHistory"],
  additionalProperties: false,
  description: "Caller's effective rights on the currently presented file (own Drive access or presentation-scoped temporary view; MP1).",
  properties: {
    access: { type: "string", enum: ["own", "temporary"] },
    role: { type: "string", enum: ["manager", "editor", "commenter", "viewer"] },
    canEdit: { type: "boolean" },
    canComment: { type: "boolean" },
    canCopy: { type: "boolean" },
    canPrint: { type: "boolean" },
    canDownload: { type: "boolean" },
    canViewHistory: { type: "boolean" },
    viewOnlyReason: { type: "string", enum: ["presenter", "organization", "temporary"] },
  },
} as const satisfies JsonSchema;

export const callPresentationSchema = {
  type: "object",
  required: ["file", "presenter", "since"],
  additionalProperties: false,
  description: "The workspace file currently presented in a call, who presents it, and its latest view state.",
  properties: {
    file: {
      type: "object",
      required: ["id", "name", "kind"],
      additionalProperties: false,
      properties: {
        id,
        name: { type: "string", minLength: 1, maxLength: 500 },
        kind: { enum: [...presentableKinds] },
      },
    },
    presenter: {
      type: "object",
      required: ["participant", "user", "name"],
      additionalProperties: false,
      properties: {
        participant: id,
        user: id,
        name: { type: "string", minLength: 1, maxLength: 200 },
        kind: { enum: ["person", "agent"] },
      },
    },
    since: time,
    viewOnly: { type: "boolean", description: "True when the presenter or organization restricts followers to view-only for this presentation." },
    view: presentationViewStateSchema,
    narration: presentationNarrationStateSchema,
  },
} as const satisfies JsonSchema;

/* ---- Capabilities and Events ---- */

const allChannels = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;
const callField = { type: "string", minLength: 1, maxLength: 64, description: "The running call's id, from meet.session.join or rtc.call.list." } as const;
const fileField = { type: "string", minLength: 1, maxLength: 128, description: "The Drive file's id (slide, sheet, doc, smartdoc or pdf)." } as const;

export const presentationCapabilities = {
  start: {
    ...allChannels,
    id: "meet.present.start",
    kind: "command",
    effect: "write",
    idempotent: false,
    requires: { scopes: ["write"] },
    acts: [
      { act: "host", resource: "rtc.call", target: "call", reaches: ["people"], undo: "meet.present.stop" },
      { act: "read", resource: "drive.file", target: "file" },
    ],
    description: "Starts presenting a workspace file (presentation, spreadsheet, document or PDF) in a running call so every participant follows via Univer view operations. One presenter is active per call; a host may pass takeover to replace an existing presentation. Participants who lack Drive access receive a view-only grant for the duration of the presentation alone and no lasting Drive access.",
    input: {
      type: "object",
      required: ["call", "file"],
      additionalProperties: false,
      properties: {
        call: callField,
        file: fileField,
        takeover: { type: "boolean", description: "True when a host takes over presentation controls from the current presenter." },
        viewOnly: { type: "boolean", description: "True when the presenter chooses view-only mode for all followers during this presentation (AGH-137)." },
        view: presentationViewOperationSchema,
      },
    },
    output: {
      type: "object",
      required: ["presentation"],
      additionalProperties: false,
      properties: { presentation: callPresentationSchema },
    },
  },
  stop: {
    ...allChannels,
    id: "meet.present.stop",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Stops the active file presentation in a call, as the current presenter or a host. Immediately revokes temporary presentation view access and evicts viewers who do not have normal Drive access to the file.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: { call: callField },
    },
    output: {
      type: "object",
      required: ["stopped"],
      additionalProperties: false,
      properties: {
        stopped: { type: "boolean" },
        presentation: callPresentationSchema,
      },
    },
  },
  view: {
    ...allChannels,
    id: "meet.present.view",
    kind: "command",
    effect: "write",
    idempotent: false,
    requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Sends a validated absolute Univer view operation (set-active-slide for editing, presentation.go-to-slide for playback, pointer, active sheet, scroll, zoom or PDF page; never a mutation) from the call's current presenter to all followers over the file's collaboration room and updates the latest view snapshot for late joiners.",
    input: {
      type: "object",
      required: ["call", "file", "operation"],
      additionalProperties: false,
      properties: {
        call: callField,
        file: fileField,
        operation: presentationViewOperationSchema,
        initial: { type: "boolean", description: "Seed the view only if no position has been published since the editor started loading." },
        memberID: { type: "string", minLength: 1, maxLength: 128, description: "Optional Univer collaboration memberID of the sender's own tab so the broadcast skips echoing to it." },
      },
    },
    output: {
      type: "object",
      required: ["view"],
      additionalProperties: false,
      properties: { view: presentationViewStateSchema },
    },
  },
  get: {
    ...allChannels,
    id: "meet.present.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    description: "Reads the active file presentation of a call you are admitted to, including the latest absolute view state for late joiners and re-sync, narration state, plus the organization's presentation throttle interval.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: { call: callField },
    },
    output: {
      type: "object",
      required: ["throttleMs"],
      additionalProperties: false,
      properties: {
        presentation: callPresentationSchema,
        throttleMs: { type: "integer", minimum: 50, maximum: 5000 },
        effectiveRights: presentationEffectiveRightsSchema,
        followerRightsPolicy: { type: "string", enum: ["own", "view_only"], description: "Organization policy meet.present.followerRights." },
      },
    },
  },
  narrate: {
    ...allChannels,
    openWorld: true,
    id: "meet.present.narrate",
    kind: "command",
    effect: "write",
    idempotent: false,
    requires: { scopes: ["write"] },
    acts: [
      { act: "host", resource: "rtc.call", target: "call", reaches: ["people", "outside"] },
      { act: "spend", resource: "models.use" },
    ],
    description: "Has the call's appointed hosting agent explain the current slide or page of the presented file aloud through the call's speech pipeline (AGH-133): reads speaker notes first when present, uses a host-supplied script when given, or drafts a concise explanation from the slide or page content. The appointing host can start a continuous lecture from the selected page and resume after a pause. Stop clears the checkpoint. Yields at once on human barge-in, host hold, slide change, or stopping the presentation, and never grants Drive access to participants.",
    input: {
      type: "object",
      required: ["call"],
      additionalProperties: false,
      properties: {
        call: callField,
        file: fileField,
        resumeAfterQuestions: { type: "boolean", description: "When starting a lecture, continue after an interrupted page receives a complete spoken answer. Defaults off." },
        action: { type: "string", enum: ["narrate", "lecture", "pause", "resume", "stop"], description: "Narrate one page, start a continuous lecture, pause, resume from the last unfinished sentence or stop and forget the checkpoint." },
        pageId: { type: "string", minLength: 1, maxLength: 128, description: "Optional native slide, sheet, or PDF page id to navigate to and narrate; defaults to the active page." },
        pageNumber: { type: "integer", minimum: 1, maximum: 500, description: "Optional 1-based slide or page number to navigate to and narrate." },
        advance: { type: "boolean", description: "True to advance to the next slide or page before narrating it." },
        script: { type: "string", minLength: 1, maxLength: 4000, description: "Optional host-prepared narration script for this slide or page; overrides speaker notes and generated explanation." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "Optional language tag for spoken narration; defaults to the appointment or meeting language." },
      },
    },
    output: {
      type: "object",
      required: ["narration"],
      additionalProperties: false,
      properties: {
        narration: presentationNarrationStateSchema,
        text: { type: "string", description: "The plain text spoken aloud for this slide or page (present when narration ran)." },
        utterance: { type: "string", minLength: 1, maxLength: 128, description: "The meet.agent.say utterance id (present when narration ran)." },
        interrupted: { type: "string", enum: ["voice", "held", "stopped", "replaced", "slide_changed", "presentation_stopped"], description: "Present when narration yielded before finishing." },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const presentationEvents: EventDefinition[] = [
  {
    type: "meet.presentation.started",
    version: 1,
    description: "Someone started presenting a workspace file in a call; read the state with meet.present.get or rtc.call.get.",
    resource: "rtc.call",
    data: {
      type: "object",
      required: ["call", "file", "kind", "presenter"],
      properties: {
        call: { type: "string", description: "The call's id." },
        file: { type: "string", description: "The presented file's id." },
        kind: { type: "string", enum: [...presentableKinds], description: "The presented file's editor kind." },
        presenter: { type: "string", description: "The presenter's participant id in the call." },
        by: { type: "string", description: "The presenter's user id." },
      },
    },
  },
  {
    type: "meet.presentation.stopped",
    version: 1,
    description: "A call's active file presentation ended and any temporary presentation view access was revoked.",
    resource: "rtc.call",
    data: {
      type: "object",
      required: ["call", "file", "presenter", "reason"],
      properties: {
        call: { type: "string", description: "The call's id." },
        file: { type: "string", description: "The file that was presented." },
        presenter: { type: "string", description: "The presenter's participant id." },
        by: { type: "string", description: "Who stopped it, by user id." },
        reason: { type: "string", enum: ["stopped", "replaced", "presenter_left", "call_ended", "appointment_ended"] },
      },
    },
  },
  {
    type: "meet.presentation.narrated",
    version: 1,
    description: "The call's hosting agent started, finished, or yielded spoken narration for a slide or page of the presented file (never carries speech text).",
    resource: "rtc.call",
    data: {
      type: "object",
      required: ["call", "file", "active"],
      properties: {
        call: { type: "string", description: "The call's id." },
        file: { type: "string", description: "The presented file's id." },
        active: { type: "boolean", description: "True when narration started; false when it finished or yielded." },
        pageId: { type: "string", description: "The slide, sheet, or page id." },
        pageNumber: { type: "integer", description: "The 1-based slide or page number." },
        totalPages: { type: "integer", description: "Total slides or pages in the presented file." },
        source: { type: "string", enum: [...presentationNarrationSources], description: "Whether narration used speaker notes, a host script, or generated page content." },
        utterance: { type: "string", description: "The meet.agent.say utterance id, when spoken." },
        ended: { type: "string", enum: [...presentationNarrationEnds], description: "Why narration stopped or yielded." },
      },
    },
  },
];
