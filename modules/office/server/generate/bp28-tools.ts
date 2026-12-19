import { randomUUID } from "node:crypto";
import { selectCapabilityActs, type Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { imageShapes, preservesFigures, textParts, type ImageShape, type ModelService } from "@open-workspace/server-core/models";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { OfficeRepository } from "../locale/repository.ts";
import { capability, command, id, kinds, present, query } from "../tools/define.ts";
import {
  emptySmartDocument, isModern, newDocument, newSmartDocument, openDocument, placeDocBlocks, previewOf as docPreview,
  replaceContent, requireRangeRevision, revisePassage, selectedText, textOf, type DocumentRange,
} from "../tools/docs.ts";
import { officeEvents } from "../tools/events.ts";
import { initialContent } from "../tools/initial-content.ts";
import type { ToolKit } from "../tools/kit.ts";
import { savedResult } from "../tools/recovery.ts";
import { protectedEdit, type UnitKind } from "../tools/session.ts";
import { openWorkbook, previewOf as sheetPreview, readSheet, writeRows, type Cell, type Workbook } from "../tools/sheets.ts";
import { presentations } from "../tools/slide.tools.ts";
import { readPresentation, changeSlide } from "../tools/slides.ts";
import {
  applyLocalCorrection, extractSheetTextEntries, extractSlideTextEntries, mapSheetSuggestions, mapSlideSuggestions,
  sheetProofreadBody, SLIDE_NOTES_ELEMENT_ID, slideProofreadBody,
} from "./office-proofread.ts";
import { checkedDocBlocks, docBlocksText, docBlockSchema, MAX_BLOCKS, type DocBlock } from "./doc-draft.ts";
import {
  applyProofreadEdits, checkedAcceptedEdits, condenseMessages, condenseModelSchema, condenseStyles,
  MAX_CONDENSE_CHARS, MAX_EXTRA_INSTRUCTIONS, MAX_PROOFREAD_CHARS, MAX_SUGGESTIONS, parsedCondense, proofreadDocument,
  proofreadMessages, proofreadModelSchema, proofreadSuggestionSchema, wordCount, type CondenseStyle, type ProofreadSuggestion,
} from "./docs-ai.ts";
import {
  allowedImageTypes, decodeImageInput, MAX_IMAGE_ALT, MAX_IMAGE_BYTES, validateImageBytes, type AllowedImageType,
} from "./illustration.ts";
import {
  buildIsolatePrompt, IMAGE_ISOLATE_USE, isolatedAlt, MAX_SUBJECT_HINT, validateIsolatedOutput,
} from "./image-isolate.ts";
import { DRAFT_USE } from "./presentation.ts";
import {
  aiCellBatches, aiCellEvalSchema, aiCellMessages, checkedSheetCanvas, checkedSheetEdits, checkedSheetPlan, expandRangeCells,
  formatCell, formatRange, layoutSheetCanvas, MAX_AI_CELLS, MAX_CELL_PROMPT, MAX_SHEET_INSTRUCTIONS,
  parseAiFormula, parseCellCoord, parsedAiCellAnswers, parseRangeBounds, SHEET_AI_USE, sheetCanvasMessages,
  sheetCanvasSchema, sheetEditBlockSchema, sheetGenerateMessages, sheetPlanSchema, sheetReviseMessages, sheetReviseSchema,
  type AiCellTask, type SheetCanvas, type SheetEditBlock, type SheetPlan,
} from "./sheets-ai.ts";
import {
  CHARACTERS_CEILING, CHARACTERS_FLOOR, CHARACTERS_SETTING, DEFAULT_CHARACTERS, DEFAULT_SOURCES,
  readSources, SOURCES_CEILING, SOURCES_SETTING, type SourceLimits, type SourceReader,
} from "./sources.ts";

/*
 * BP28 capabilities (SAI-001 to SAI-007): AI in Sheets (`=AI()` cells, generate/revise spreadsheets, spreadsheet
 * canvas), Docs proofreading and condensing, and isolating an image subject. Every model call flows exclusively
 * through ModelService uses (`office.sheetAi`, `office.draft`, `office.imageIsolate`) and every edit flows through
 * `kit.change` so optimistic revision checks, events and AP5 worktree review apply identically across HTTP, MCP, CLI
 * and Flows.
 */

export interface Bp28Options {
  models: ModelService;
  kit: ToolKit;
  documents: Documents;
  snapshots: Pick<Documents, "read">;
  license: string;
  configuration?: Pick<ConfigurationService, "value">;
  repository?: OfficeRepository;
  events?: Events;
  blobs?: BlobStorage;
  aiFeedback?: () => Pick<AiFeedbackPort, "registerOutput"> | undefined;
}

const workbooks: UnitKind<Workbook> = {
  type: kinds.sheet,
  open: (api, file, snapshot) => openWorkbook(api, file.id, file.name, snapshot),
  save: (workbook) => workbook.save(),
  preview: sheetPreview,
};

const nativeDocs: UnitKind<ReturnType<typeof openDocument>> = {
  type: kinds.doc,
  open: (api, file, snapshot) => snapshot === undefined
    ? (file.kind === "smartdoc" ? emptySmartDocument(api, file.id, file.name) : newDocument(api, file.id, file.name, undefined))
    : openDocument(api, file.id, file.name, snapshot),
  save: (document) => document.save(),
  preview: (document) => docPreview(document.save()),
};

const notices = { type: "array", items: { type: "string" }, description: "Notices to show beside the result, such as a truncated source or budget warning." } as const;
const sourceIds = { type: "array", maxItems: SOURCES_CEILING, uniqueItems: true, items: { type: "string", minLength: 1 }, description: "Optional Drive document, smart document or presentation IDs to take facts from as the caller." } as const;
const documentRangeSchema = {
  type: "object", required: ["start", "end", "revision"], additionalProperties: false,
  description: "Optional editor selection in UTF-16 offsets, start inclusive and end exclusive, at its saved revision.",
  properties: {
    start: { type: "integer", minimum: 0 },
    end: { type: "integer", minimum: 1 },
    revision: { type: "integer", minimum: 0 },
    segment: { type: "string", description: "Optional header or footer segment ID." },
  },
} as const;

const together = (...lists: (readonly string[] | undefined)[]) => {
  const all = [...new Set(lists.flatMap((list) => list ?? []))];
  return all.length ? { notices: all } : {};
};

async function readStreamBounded(stream: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > limit) throw new WorkspaceError("invalid_input", `Images are at most ${Math.floor(limit / (1024 * 1024))} MB.`);
    chunks.push(Buffer.from(chunk));
  }
  return Uint8Array.from(Buffer.concat(chunks));
}

export function bp28Tools(options: Bp28Options): Capability[] {
  const { models, kit, documents, license } = options;

  const reader: SourceReader = {
    find: (context, given) => documents.find(callerOf(context), given),
    async text(context, file) {
      if (file.kind === "slide") {
        const deck = await kit.read(context, file, presentations, (_api, presentation) => readPresentation(presentation));
        return deck.slides.map((slide) => [`Slide ${slide.number}`, ...slide.elements.map((element) => element.text ?? ""), slide.notes ? `Notes: ${slide.notes}` : ""].filter(Boolean).join("\n")).join("\n\n");
      }
      const { snapshot } = await options.snapshots.read(callerOf(context), file.id);
      return snapshot === undefined ? "" : textOf(snapshot);
    },
  };

  const setting = async (context: ExecutionContext, key: string, fallback: number, floor: number, ceiling: number) =>
    Math.min(ceiling, Math.max(floor, await options.configuration?.value<number>(key, placesOf(context.workspace)) ?? fallback));

  const limits = async (context: ExecutionContext): Promise<SourceLimits> => ({
    maxSources: await setting(context, SOURCES_SETTING, DEFAULT_SOURCES, 1, SOURCES_CEILING),
    characters: await setting(context, CHARACTERS_SETTING, DEFAULT_CHARACTERS, CHARACTERS_FLOOR, CHARACTERS_CEILING),
  });

  const requireNonProtected = (file: { name: string; protected?: boolean }) => {
    if (file.protected) {
      throw new WorkspaceError("forbidden", `${file.name} is protected: its content opens only in an approved browser and is never sent to a model. Nothing was sent to a model.`, { detail: { protected: true } });
    }
  };

  const requireEditable = async (context: ExecutionContext, file: { id: string; name: string; protected?: boolean }, kindLabel: string) => {
    if (!await documents.allowed(callerOf(context), file.id, "edit")) {
      throw new WorkspaceError("forbidden", file.protected ? protectedEdit(file.name) : `Editing this ${kindLabel} requires edit access.`, file.protected ? { detail: { protected: true } } : {});
    }
  };

  // ---------------------------------------------------------------------------
  // 1. Call a model from a cell (=AI()) — office.sheet.ai.cell (SAI-001)
  // ---------------------------------------------------------------------------
  const sheetAiCell = capability<{
    id: string; sheet?: string; cell?: string; range?: string; prompt?: string; contextRange?: string;
    expectedRevision?: number; apply?: boolean;
  }>({
    ...command, id: "office.sheet.ai.cell", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Calls the organization's configured AI in Sheets model (`office.sheetAi`) for a cell, a batch range, or `=AI(\"prompt\", range)` formulas already present on a worksheet. Reads optional context cells strictly as untrusted data, writes non-formula-injected results into the sheet at expectedRevision (routed to the caller's worktree under AP5 review) and records provenance. Set apply to false to preview results without changing the workbook.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        sheet: { type: "string", minLength: 1, description: "Worksheet name. Defaults to the first sheet." },
        cell: { type: "string", minLength: 2, maxLength: 16, description: "Single target cell such as C2. Mutually optional with range." },
        range: { type: "string", minLength: 2, maxLength: 32, description: "Target cell range for batch evaluation such as C2:C5, or range to scan for =AI() formulas." },
        prompt: { type: "string", minLength: 1, maxLength: MAX_CELL_PROMPT, description: "Prompt to evaluate for the target cell or range. Leave out to scan and evaluate =AI(...) formulas already in the target range or sheet." },
        contextRange: { type: "string", minLength: 2, maxLength: 32, description: "Optional cell range such as A2:B5 whose values are passed as context. Matching row counts pair row by row." },
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the spreadsheet to require before writing." },
        apply: { type: "boolean", description: "Whether to write evaluated results into the sheet. Defaults to true." },
      },
    },
    output: {
      type: "object", required: ["applied", "sheet", "range", "revision", "results"],
      properties: {
        applied: { type: "boolean" },
        sheet: { type: "string" },
        range: { type: "string" },
        revision: { type: "integer" },
        results: {
          type: "array",
          items: {
            type: "object", required: ["cell", "prompt", "value"],
            properties: {
              cell: { type: "string" },
              prompt: { type: "string" },
              contextRange: { type: "string" },
              value: { type: "string" },
            },
          },
        },
        provenance: {
          type: "object", required: ["id", "recordedAt"],
          properties: { id: { type: "string" }, recordedAt: { type: "number" } },
        },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply !== false;
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "sheet");
    requireNonProtected(file);
    await requireEditable(context, file, "spreadsheet");
    const sheetName = present(input.sheet)?.trim();
    const explicitPrompt = present(input.prompt)?.trim();
    if (explicitPrompt && explicitPrompt.length > MAX_CELL_PROMPT) {
      throw new WorkspaceError("invalid_input", `Prompt is at most ${MAX_CELL_PROMPT} characters long.`);
    }
    if (input.cell && input.range) {
      throw new WorkspaceError("invalid_input", "Specify either cell or range, not both.");
    }
    const targetRef = present(input.range)?.trim() ?? present(input.cell)?.trim();
    if (explicitPrompt && !targetRef) {
      throw new WorkspaceError("invalid_input", "Specify a target cell or range (such as C2 or C2:C5) when giving a prompt.");
    }

    const { revision: sourceRevision } = await options.snapshots.read(owner, file.id);
    if (input.expectedRevision !== undefined && sourceRevision !== input.expectedRevision) {
      throw new WorkspaceError("precondition_failed", "The spreadsheet changed since you inspected it. Reload and try again.");
    }

    // Read workbook to collect tasks (either explicit cell/range + prompt or existing =AI(...) formulas).
    const collected = await kit.read(context, file, workbooks, (_api, workbook) => {
      const base = readSheet(workbook, sheetName, targetRef);
      const tasks: AiCellTask[] = [];
      let effectiveRange = targetRef ?? base.range ?? "A1";

      if (explicitPrompt && targetRef) {
        const bounds = parseRangeBounds(targetRef);
        const cells = expandRangeCells(bounds);
        effectiveRange = formatRange(bounds);
        const ctxRef = present(input.contextRange)?.trim();
        let ctxBounds: ReturnType<typeof parseRangeBounds> | undefined;
        let ctxValues: Cell[][] | undefined;
        if (ctxRef) {
          ctxBounds = parseRangeBounds(ctxRef);
          ctxValues = readSheet(workbook, base.sheet, formatRange(ctxBounds)).values;
        }
        const targetRowCount = bounds.bottom - bounds.top + 1;
        const rowPaired = Boolean(ctxBounds && ctxValues && (ctxBounds.bottom - ctxBounds.top + 1) === targetRowCount && targetRowCount > 1);
        for (const entry of cells) {
          if (rowPaired && ctxBounds && ctxValues) {
            const rowOffset = entry.row - bounds.top;
            const rowCtxRange = formatRange({ top: ctxBounds.top + rowOffset, left: ctxBounds.left, bottom: ctxBounds.top + rowOffset, right: ctxBounds.right });
            tasks.push({ cell: entry.cell, prompt: explicitPrompt, contextRange: rowCtxRange, contextValues: [ctxValues[rowOffset] ?? []] });
          } else {
            tasks.push({
              cell: entry.cell,
              prompt: explicitPrompt,
              ...(ctxBounds ? { contextRange: formatRange(ctxBounds), contextValues: ctxValues } : {}),
            });
          }
        }
      } else {
        const formulas = base.formulas ?? {};
        for (const [address, formula] of Object.entries(formulas)) {
          const parsed = parseAiFormula(formula);
          if (!parsed) continue;
          let contextValues: Cell[][] | undefined;
          let contextRange: string | undefined;
          if (parsed.contextRange) {
            contextValues = readSheet(workbook, parsed.contextSheet ?? base.sheet, parsed.contextRange).values;
            contextRange = parsed.contextSheet ? `${parsed.contextSheet}!${parsed.contextRange}` : parsed.contextRange;
          }
          tasks.push({
            cell: address,
            prompt: parsed.prompt,
            ...(contextRange ? { contextRange, contextValues } : {}),
          });
          if (tasks.length >= MAX_AI_CELLS) break;
        }
        if (!tasks.length) {
          throw new WorkspaceError("invalid_input", "No =AI() formulas were found in the specified range. Enter a prompt or add an =AI(\"prompt\", range) formula first.");
        }
        const coords = tasks.map((task) => parseCellCoord(task.cell));
        effectiveRange = formatRange({
          top: Math.min(...coords.map((c) => c.row)),
          left: Math.min(...coords.map((c) => c.col)),
          bottom: Math.max(...coords.map((c) => c.row)),
          right: Math.max(...coords.map((c) => c.col)),
        });
      }
      return { sheet: base.sheet, range: effectiveRange, tasks };
    }, input.expectedRevision);

    const authorize = async () => {
      const now = await documents.find(owner, file.id);
      if (!now) throw new WorkspaceError("forbidden", "The spreadsheet can no longer be read. Nothing was sent to a model.");
      requireNonProtected(now);
      if (!await documents.allowed(owner, file.id, "edit")) {
        throw new WorkspaceError("forbidden", "Editing this spreadsheet is no longer allowed.");
      }
    };

    const mapped = new Map<string, string>();
    const notices = new Set<string>();
    for (const tasks of aiCellBatches(collected.tasks)) {
      const answer = await models.generate({
        use: SHEET_AI_USE,
        output: aiCellEvalSchema(tasks),
        maxOutputTokens: Math.min(4_000, 128 * tasks.length + 256),
        authorize,
        messages: aiCellMessages(collected.sheet, tasks),
      }, context);
      for (const [cell, value] of parsedAiCellAnswers(answer.output, tasks)) mapped.set(cell, value);
      for (const notice of answer.notices ?? []) notices.add(notice);
    }
    const results = collected.tasks.map((task) => ({
      cell: task.cell,
      prompt: task.prompt,
      ...(task.contextRange ? { contextRange: task.contextRange } : {}),
      value: mapped.get(task.cell.toUpperCase()) ?? "",
    }));

    if (!apply) {
      return {
        applied: false,
        sheet: collected.sheet,
        range: collected.range,
        revision: sourceRevision,
        results,
        ...together([...notices]),
      };
    }

    await kit.change(context, "office.sheet.ai.cell", file, workbooks, async (api, workbook) => {
      for (const item of results) {
        await writeRows(api, workbook, collected.sheet, item.cell, [[item.value]]);
      }
    }, input.expectedRevision);

    const { revision: resultRevision } = await options.snapshots.read(owner, file.id);
    const provenanceId = randomUUID();
    const recordedAt = Date.now();
    await options.repository?.saveAiProvenance({
      workspace: owner.workspace,
      id: provenanceId,
      file: file.id,
      sheet: collected.sheet,
      targetRange: collected.range,
      capability: "office.sheet.ai.cell",
      sourceRevision,
      resultRevision,
      cells: results,
      createdAt: recordedAt,
      createdBy: owner.user,
    });
    await options.events?.publish(context, officeEvents.sheetAiEvaluated.type, {
      id: file.id, sheet: collected.sheet, range: collected.range, cells: results.length, revision: resultRevision, provenanceId,
    }, { subject: file.id });

    return {
      applied: true,
      sheet: collected.sheet,
      range: collected.range,
      revision: resultRevision,
      results,
      provenance: { id: provenanceId, recordedAt },
      ...together([...notices]),
    };
  });

  // ---------------------------------------------------------------------------
  // 2a. Generate a spreadsheet — office.sheet.generate (SAI-002)
  // ---------------------------------------------------------------------------
  const sheetGenerate = capability<{
    instructions?: string; plan?: SheetPlan; id?: string; sheet?: string; cell?: string;
    expectedRevision?: number; name?: string; folder?: string; sources?: string[]; apply?: boolean;
  }>({
    ...command, id: "office.sheet.generate", idempotent: false, openWorld: true,
    acts: [
      { act: "create", resource: "drive.file", undo: "drive.file.trash", unless: "id" },
      { act: "edit", resource: "drive.file", target: "id", when: "id" },
    ],
    description: "Generates a structured spreadsheet table with column headers, data and working formulas from instructions through `office.sheetAi`. Pass apply: false to preview the generated plan without creating or editing any file, then pass that reviewed plan back with apply: true (or leave apply true to generate and apply in one step). With id, inserts into the target workbook at expectedRevision (routed to the caller's worktree under AP5); without id, creates a new spreadsheet in Drive.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        instructions: { type: "string", minLength: 1, maxLength: MAX_SHEET_INSTRUCTIONS, description: "What table, columns, data and formulas to create." },
        plan: { ...sheetPlanSchema, description: "Optional reviewed plan from an earlier preview (apply: false) to write directly without calling the model again." },
        id: { ...id, description: "Optional existing spreadsheet ID to write the table into. Leave out to create a new spreadsheet." },
        sheet: { type: "string", minLength: 1, description: "Target worksheet name when writing into an existing workbook." },
        cell: { type: "string", minLength: 2, maxLength: 16, description: "Top-left cell to place the table at, such as A1. Defaults to A1." },
        expectedRevision: { type: "integer", minimum: 0, description: "With id: exact saved revision of the spreadsheet." },
        name: { type: "string", minLength: 1, maxLength: 160, description: "Without id: file name for the new spreadsheet." },
        folder: { type: "string", minLength: 1, description: "Without id: destination folder or shared drive ID." },
        sources: sourceIds,
        apply: { type: "boolean", description: "Whether to write the generated table into the workbook or create a new file. Defaults to true." },
      },
    },
    output: {
      type: "object", required: ["applied", "plan"],
      properties: {
        applied: { type: "boolean" },
        plan: sheetPlanSchema,
        file: fileEntrySchema,
        revision: { type: "integer" },
        sheet: { type: "string" },
        range: { type: ["string", "null"] },
        values: { type: "array", items: { type: "array" } },
        formulas: { type: "object" },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply !== false;
    const adding = input.id !== undefined;
    if (!adding && (input.expectedRevision !== undefined || input.cell !== undefined)) {
      throw new WorkspaceError("invalid_input", "expectedRevision and cell belong to an existing spreadsheet named by id.");
    }
    if (adding && (input.name !== undefined || input.folder !== undefined)) {
      throw new WorkspaceError("invalid_input", "name and folder belong to a new spreadsheet: omit id to create one.");
    }
    const owner = callerOf(context);
    const words = present(input.instructions)?.trim();
    if (!input.plan && !words) throw new WorkspaceError("invalid_input", "Describe the spreadsheet table to generate, or supply a reviewed plan.");
    if (words && words.length > MAX_SHEET_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Instructions are at most ${MAX_SHEET_INSTRUCTIONS} characters long.`);
    }
    const startCell = present(input.cell)?.trim() || "A1";
    parseCellCoord(startCell);

    const target = adding ? await kit.fileOf(context, input.id!, "sheet") : undefined;
    if (target) {
      requireNonProtected(target);
      await requireEditable(context, target, "spreadsheet");
      const { revision } = await options.snapshots.read(owner, target.id);
      if (input.expectedRevision !== undefined && revision !== input.expectedRevision) {
        throw new WorkspaceError("precondition_failed", "The spreadsheet changed since the preview was prepared. Generate a fresh preview.");
      }
    } else if (apply && input.folder !== undefined) {
      const folder = await documents.find(owner, input.folder);
      if (!folder || (folder.kind !== "folder" && folder.kind !== "project")) {
        throw new WorkspaceError("not_found", "There is no folder or shared drive with that id that you can see.");
      }
      if (!await documents.allowed(owner, folder.id, "create_child")) {
        throw new WorkspaceError("forbidden", `You may not add files to ${folder.name}.`);
      }
    }

    let plan: SheetPlan;
    let sourceNotices: readonly string[] | undefined;
    let modelNotices: readonly string[] | undefined;
    if (input.plan) {
      plan = checkedSheetPlan(input.plan);
    } else {
      const sources = await readSources(reader, context, input.sources, await limits(context));
      sourceNotices = sources.notices;
      const answer = await models.generate({
        use: SHEET_AI_USE,
        output: sheetPlanSchema,
        maxOutputTokens: 4_000,
        allowance: "sheetGeneration",
        async authorize() {
          await sources.authorize();
          if (target) {
            const now = await documents.find(owner, target.id);
            if (!now) throw new WorkspaceError("forbidden", "The spreadsheet can no longer be read. Nothing was sent to a model.");
            requireNonProtected(now);
            if (!await documents.allowed(owner, target.id, "edit")) {
              throw new WorkspaceError("forbidden", "Editing this spreadsheet is no longer allowed.");
            }
          }
        },
        messages: sheetGenerateMessages({ instructions: words!, sheetName: present(input.sheet)?.trim(), startCell, sources: sources.list }),
      }, context);
      plan = checkedSheetPlan(answer.output);
      modelNotices = answer.notices;
    }

    const told = together(sourceNotices, modelNotices);
    if (!apply) {
      return { applied: false, plan, ...told };
    }

    const allRows: Cell[][] = [plan.headers, ...plan.rows];
    const targetSheetName = present(input.sheet)?.trim() || plan.sheetName;
    if (target) {
      const view = await kit.change(context, "office.sheet.generate", target, workbooks, async (api, workbook) => {
        const written = await writeRows(api, workbook, targetSheetName, startCell, allRows);
        const ws = workbook.getSheetByName(written.sheet);
        if (ws) {
          const origin = parseCellCoord(startCell);
          ws.getRange(origin.row, origin.col, 1, plan.headers.length).setBackground("#E8F0FE").setFontWeight("bold");
        }
        return written;
      }, input.expectedRevision);
      const { revision } = await options.snapshots.read(owner, target.id);
      return {
        applied: true,
        plan,
        file: await documents.find(owner, target.id) ?? target,
        revision,
        sheet: view.sheet,
        range: view.range,
        values: view.values,
        ...(view.formulas ? { formulas: view.formulas } : {}),
        ...told,
      };
    }

    const file = { id: randomUUID(), kind: "sheet" as const, name: present(input.name)?.trim() || plan.title, parentId: input.folder ?? null };
    const content = await initialContent(license, file, { rows: allRows });
    const made = await documents.create(owner, file, content, (entry) => savedResult(entry.id, { applied: true, plan, file: entry, ...told }));
    await options.aiFeedback?.()?.registerOutput({
      workspace: context.workspace,
      outputId: made.id,
      outputKind: "generated_doc",
      app: "office",
      useId: SHEET_AI_USE,
      knowledgeSources: (input.sources ?? []).map((id) => `drive.file:${id}`),
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      recipientUserId: context.actor.id,
      outputText: plan.title,
    }).catch(() => undefined);
    const { revision } = await options.snapshots.read(owner, made.id);
    const view = await kit.read(context, made, workbooks, (_api, workbook) => readSheet(workbook));
    return {
      applied: true,
      plan,
      file: made,
      revision,
      sheet: view.sheet,
      range: view.range,
      values: view.values,
      ...(view.formulas ? { formulas: view.formulas } : {}),
      ...told,
    };
  });

  // ---------------------------------------------------------------------------
  // 2b. Revise a spreadsheet — office.sheet.revise (SAI-002)
  // ---------------------------------------------------------------------------
  const sheetRevise = capability<{
    id: string; instructions?: string; sheet?: string; range?: string;
    expectedRevision?: number; apply?: boolean; edits?: SheetEditBlock[]; summary?: string;
  }>({
    ...command, id: "office.sheet.revise", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Revises existing ranges, values or formulas in a spreadsheet from instructions through `office.sheetAi`. Set apply: false to preview the proposed cell blocks and summary before anything changes, then apply the reviewed edits at expectedRevision as one collaborative changeset (routed to the caller's worktree under AP5).",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        instructions: { type: "string", minLength: 1, maxLength: MAX_SHEET_INSTRUCTIONS, description: "How to revise the selected range or worksheet." },
        sheet: { type: "string", minLength: 1, description: "Worksheet name. Defaults to the first sheet." },
        range: { type: "string", minLength: 2, maxLength: 32, description: "Optional A1 range to inspect and revise. Defaults to the sheet's used range." },
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the spreadsheet." },
        apply: { type: "boolean", description: "Whether to apply the proposed edits into the workbook. Defaults to true." },
        edits: { type: "array", items: sheetEditBlockSchema, description: "Optional reviewed edit blocks from an earlier preview to apply directly." },
        summary: { type: "string", maxLength: 500, description: "Optional summary accompanying reviewed edits." },
      },
    },
    output: {
      type: "object", required: ["applied", "sheet", "revision", "summary", "edits"],
      properties: {
        applied: { type: "boolean" },
        sheet: { type: "string" },
        revision: { type: "integer" },
        summary: { type: "string" },
        edits: { type: "array", items: sheetEditBlockSchema },
        range: { type: ["string", "null"] },
        values: { type: "array", items: { type: "array" } },
        formulas: { type: "object" },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply !== false;
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "sheet");
    requireNonProtected(file);
    await requireEditable(context, file, "spreadsheet");
    const words = present(input.instructions)?.trim();
    if (!input.edits && !words) throw new WorkspaceError("invalid_input", "Describe how to revise the spreadsheet, or supply reviewed edits.");
    if (words && words.length > MAX_SHEET_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Instructions are at most ${MAX_SHEET_INSTRUCTIONS} characters long.`);
    }

    const { revision: beforeRevision } = await options.snapshots.read(owner, file.id);
    if (input.expectedRevision !== undefined && beforeRevision !== input.expectedRevision) {
      throw new WorkspaceError("precondition_failed", "The spreadsheet changed since the revision proposal was created.");
    }
    const sheetName = present(input.sheet)?.trim();
    const rangeRef = present(input.range)?.trim();
    const snapshot = await kit.read(context, file, workbooks, (_api, workbook) => readSheet(workbook, sheetName, rangeRef), input.expectedRevision);

    let edits: SheetEditBlock[];
    let summary: string;
    let modelNotices: readonly string[] | undefined;

    if (input.edits) {
      edits = checkedSheetEdits(input.edits);
      summary = present(input.summary)?.trim() || "Applied reviewed spreadsheet revisions.";
    } else {
      const answer = await models.generate({
        use: SHEET_AI_USE,
        output: sheetReviseSchema,
        maxOutputTokens: 4_000,
        allowance: "sheetGeneration",
        async authorize() {
          const now = await documents.find(owner, file.id);
          if (!now) throw new WorkspaceError("forbidden", "The spreadsheet can no longer be read. Nothing was sent to a model.");
          requireNonProtected(now);
          if (!await documents.allowed(owner, file.id, "edit")) {
            throw new WorkspaceError("forbidden", "Editing this spreadsheet is no longer allowed.");
          }
        },
        messages: sheetReviseMessages({
          instructions: words!,
          sheetName: snapshot.sheet,
          range: snapshot.range,
          values: snapshot.values,
          formulas: snapshot.formulas,
        }),
      }, context);
      const parsed = answer.output as { summary?: unknown; edits?: unknown } | undefined;
      edits = checkedSheetEdits(parsed?.edits);
      summary = typeof parsed?.summary === "string" && parsed.summary.trim() ? parsed.summary.trim().slice(0, 500) : "Revised spreadsheet cells.";
      modelNotices = answer.notices;
    }

    if (!apply) {
      return {
        applied: false,
        sheet: snapshot.sheet,
        revision: beforeRevision,
        summary,
        edits,
        ...together(modelNotices),
      };
    }

    const view = await kit.change(context, "office.sheet.revise", file, workbooks, async (api, workbook) => {
      for (const block of edits) {
        await writeRows(api, workbook, snapshot.sheet, block.cell, block.rows);
      }
      return readSheet(workbook, snapshot.sheet, rangeRef);
    }, input.expectedRevision);

    const { revision } = await options.snapshots.read(owner, file.id);
    return {
      applied: true,
      sheet: view.sheet,
      revision,
      summary,
      edits,
      range: view.range,
      values: view.values,
      ...(view.formulas ? { formulas: view.formulas } : {}),
      ...together(modelNotices),
    };
  });

  // ---------------------------------------------------------------------------
  // 3. Create a spreadsheet canvas — office.sheet.canvas (SAI-003)
  // ---------------------------------------------------------------------------
  const sheetCanvas = capability<{
    instructions?: string; canvas?: SheetCanvas; id?: string; expectedRevision?: number;
    name?: string; folder?: string; sources?: string[]; apply?: boolean;
  }>({
    ...command, id: "office.sheet.canvas", idempotent: false, openWorld: true,
    acts: [
      { act: "create", resource: "drive.file", undo: "drive.file.trash", unless: "id" },
      { act: "edit", resource: "drive.file", target: "id", when: "id" },
    ],
    description: "Creates or iteratively refines a live, editable spreadsheet canvas (title, summary, KPI metric blocks, structured tables, formulas and accent formatting) via `office.sheetAi`. Defaults to apply: false so the user can edit KPIs, headers and cells or refine with follow-up instructions; pass apply: true to materialize the canvas into an open workbook (at expectedRevision, routed to worktree under AP5) or into a new spreadsheet.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        instructions: { type: "string", minLength: 1, maxLength: MAX_SHEET_INSTRUCTIONS, description: "What spreadsheet canvas to create, or how to refine the supplied canvas." },
        canvas: { ...sheetCanvasSchema, description: "Existing canvas to refine (with instructions) or to apply directly (with apply: true)." },
        id: { ...id, description: "Optional existing spreadsheet ID to apply the canvas into." },
        expectedRevision: { type: "integer", minimum: 0, description: "With id: exact saved revision of the spreadsheet." },
        name: { type: "string", minLength: 1, maxLength: 160, description: "Without id: file name for a newly created workbook." },
        folder: { type: "string", minLength: 1, description: "Without id: destination folder or shared drive ID." },
        sources: sourceIds,
        apply: { type: "boolean", description: "Whether to write the canvas into the workbook. Defaults to false (preview and refine first)." },
      },
    },
    output: {
      type: "object", required: ["applied", "canvas"],
      properties: {
        applied: { type: "boolean" },
        canvas: sheetCanvasSchema,
        file: fileEntrySchema,
        revision: { type: "integer" },
        sheet: { type: "string" },
        range: { type: ["string", "null"] },
        values: { type: "array", items: { type: "array" } },
        formulas: { type: "object" },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply === true;
    const adding = input.id !== undefined;
    if (!adding && input.expectedRevision !== undefined) {
      throw new WorkspaceError("invalid_input", "expectedRevision belongs to an existing spreadsheet named by id.");
    }
    if (adding && (input.name !== undefined || input.folder !== undefined)) {
      throw new WorkspaceError("invalid_input", "name and folder belong to a new spreadsheet: omit id to create one.");
    }
    const owner = callerOf(context);
    const words = present(input.instructions)?.trim();
    if (!words && !input.canvas) {
      throw new WorkspaceError("invalid_input", "Describe the spreadsheet canvas to create, or provide a canvas to apply.");
    }
    if (words && words.length > MAX_SHEET_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Instructions are at most ${MAX_SHEET_INSTRUCTIONS} characters long.`);
    }
    const existingCanvas = input.canvas ? checkedSheetCanvas(input.canvas) : undefined;

    const target = adding ? await kit.fileOf(context, input.id!, "sheet") : undefined;
    if (target) {
      requireNonProtected(target);
      await requireEditable(context, target, "spreadsheet");
      const { revision } = await options.snapshots.read(owner, target.id);
      if (input.expectedRevision !== undefined && revision !== input.expectedRevision) {
        throw new WorkspaceError("precondition_failed", "The spreadsheet changed since the canvas was opened. Apply again against the latest revision.");
      }
    } else if (apply && input.folder !== undefined) {
      const folder = await documents.find(owner, input.folder);
      if (!folder || (folder.kind !== "folder" && folder.kind !== "project")) {
        throw new WorkspaceError("not_found", "There is no folder or shared drive with that id that you can see.");
      }
      if (!await documents.allowed(owner, folder.id, "create_child")) {
        throw new WorkspaceError("forbidden", `You may not add files to ${folder.name}.`);
      }
    }

    let canvas: SheetCanvas;
    let sourceNotices: readonly string[] | undefined;
    let modelNotices: readonly string[] | undefined;

    if (words) {
      const sources = await readSources(reader, context, input.sources, await limits(context));
      sourceNotices = sources.notices;
      const answer = await models.generate({
        use: SHEET_AI_USE,
        output: sheetCanvasSchema,
        maxOutputTokens: 4_000,
        allowance: "sheetCanvas",
        async authorize() {
          await sources.authorize();
          if (target) {
            const now = await documents.find(owner, target.id);
            if (!now) throw new WorkspaceError("forbidden", "The spreadsheet can no longer be read. Nothing was sent to a model.");
            requireNonProtected(now);
            if (!await documents.allowed(owner, target.id, "edit")) {
              throw new WorkspaceError("forbidden", "Editing this spreadsheet is no longer allowed.");
            }
          }
        },
        messages: sheetCanvasMessages({ instructions: words, current: existingCanvas, sources: sources.list }),
      }, context);
      canvas = checkedSheetCanvas(answer.output);
      modelNotices = answer.notices;
    } else {
      canvas = existingCanvas!;
    }

    const told = together(sourceNotices, modelNotices);
    if (!apply) {
      return { applied: false, canvas, ...told };
    }

    const layout = layoutSheetCanvas(canvas);
    const accent = canvas.accentColor ?? "#1A73E8";
    const styleCanvasSheet = (workbook: Workbook, sheetName: string) => {
      const ws = workbook.getSheetByName(sheetName);
      if (!ws) return;
      ws.getRange(layout.titleRow, 0, 1, layout.width).setFontWeight("bold").setFontSize(14).setBackground("#E8F0FE");
      if (layout.kpiLabelRow !== undefined && layout.kpiValueRow !== undefined && layout.kpiCount > 0) {
        ws.getRange(layout.kpiLabelRow, 0, 1, layout.kpiCount).setFontWeight("bold").setBackground("#F1F3F4");
        ws.getRange(layout.kpiValueRow, 0, 1, layout.kpiCount).setFontWeight("bold").setFontSize(13).setBackground("#F8F9FA");
      }
      for (const row of layout.tableTitleRows) {
        ws.getRange(row, 0, 1, layout.width).setFontWeight("bold");
      }
      for (const header of layout.tableHeaderRows) {
        ws.getRange(header.row, 0, 1, header.columns).setBackground(accent).setFontColor("#FFFFFF").setFontWeight("bold");
      }
      for (let col = 0; col < layout.width; col++) {
        ws.setColumnWidth(col, 148);
      }
    };

    if (target) {
      const view = await kit.change(context, "office.sheet.canvas", target, workbooks, async (api, workbook) => {
        const written = await writeRows(api, workbook, canvas.sheetName, "A1", layout.rows);
        styleCanvasSheet(workbook, written.sheet);
        return written;
      }, input.expectedRevision);
      const { revision } = await options.snapshots.read(owner, target.id);
      return {
        applied: true,
        canvas,
        file: await documents.find(owner, target.id) ?? target,
        revision,
        sheet: view.sheet,
        range: view.range,
        values: view.values,
        ...(view.formulas ? { formulas: view.formulas } : {}),
        ...told,
      };
    }

    const file = { id: randomUUID(), kind: "sheet" as const, name: present(input.name)?.trim() || canvas.title, parentId: input.folder ?? null };
    const content = await initialContent(license, file, { rows: layout.rows });
    const made = await documents.create(owner, file, content, (entry) => savedResult(entry.id, { applied: true, canvas, file: entry, ...told }));
    await options.aiFeedback?.()?.registerOutput({
      workspace: context.workspace,
      outputId: made.id,
      outputKind: "generated_doc",
      app: "office",
      useId: SHEET_AI_USE,
      knowledgeSources: (input.sources ?? []).map((id) => `drive.file:${id}`),
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      recipientUserId: context.actor.id,
      outputText: canvas.title,
    }).catch(() => undefined);
    const view = await kit.change(context, "office.sheet.canvas", made, workbooks, async (_api, workbook) => {
      const first = workbook.getSheets()[0];
      if (first) {
        if (first.getSheetName() !== canvas.sheetName && !workbook.getSheetByName(canvas.sheetName)) {
          first.setName(canvas.sheetName);
        }
        styleCanvasSheet(workbook, first.getSheetName());
      }
      return readSheet(workbook);
    });
    const { revision } = await options.snapshots.read(owner, made.id);
    return {
      applied: true,
      canvas,
      file: made,
      revision,
      sheet: view.sheet,
      range: view.range,
      values: view.values,
      ...(view.formulas ? { formulas: view.formulas } : {}),
      ...told,
    };
  });

  // ---------------------------------------------------------------------------
  // 4. Document proofreading — office.doc.proofread (SAI-005)
  // ---------------------------------------------------------------------------
  const docProofread = capability<{
    id: string; expectedRevision?: number; range?: DocumentRange; focus?: string;
    apply?: boolean; accepted?: { original: string; replacement: string }[]; correctedText?: string;
  }>({
    ...command, id: "office.doc.proofread", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Proofreads a whole doc/smart doc or a selected passage through `office.draft` and returns structured grammar, spelling, punctuation and clarity suggestions with explanations. Defaults to apply: false so the author can review, accept or dismiss individual suggestions; pass apply: true (optionally with accepted corrections or correctedText) to write the reviewed text in one collaborative changeset at expectedRevision (routed to the caller's worktree under AP5).",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the document." },
        range: documentRangeSchema,
        focus: { type: "string", maxLength: MAX_EXTRA_INSTRUCTIONS, description: "Optional proofreading focus such as formal tone or punctuation." },
        apply: { type: "boolean", description: "Whether to apply the corrections to the document. Defaults to false (return suggestions for review)." },
        accepted: {
          type: "array", maxItems: MAX_SUGGESTIONS,
          description: "With apply: true, specific accepted { original, replacement } corrections to apply without calling the model again.",
          items: {
            type: "object", required: ["original", "replacement"], additionalProperties: false,
            properties: { original: { type: "string", minLength: 1 }, replacement: { type: "string", minLength: 1 } },
          },
        },
        correctedText: { type: "string", minLength: 1, description: "With apply: true, reviewed replacement text to write at expectedRevision without calling the model again." },
      },
    },
    output: {
      type: "object", required: ["applied", "revision", "changed", "suggestions", "correctedText"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
        changed: { type: "boolean" },
        suggestions: { type: "array", items: proofreadSuggestionSchema },
        correctedText: { type: "string" },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply === true;
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "doc", "smartdoc");
    requireNonProtected(file);
    await requireEditable(context, file, "document");
    const focus = present(input.focus)?.trim();
    if (focus && focus.length > MAX_EXTRA_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Proofreading focus is at most ${MAX_EXTRA_INSTRUCTIONS} characters long.`);
    }

    const { snapshot, revision } = await options.snapshots.read(owner, file.id);
    const wantedRev = input.range?.revision ?? input.expectedRevision;
    if (wantedRev !== undefined && revision !== wantedRev) {
      throw new WorkspaceError("precondition_failed", "The document changed since proofreading started. Request a fresh review.");
    }
    if (input.range) requireRangeRevision(input.range, revision);

    const originalText = input.range
      ? selectedText(snapshot, input.range)
      : (snapshot === undefined ? "" : textOf(snapshot)).trim();
    if (!originalText) {
      throw new WorkspaceError("invalid_input", `${file.name} has no text to proofread.`);
    }
    if (originalText.length > MAX_PROOFREAD_CHARS) {
      throw new WorkspaceError("invalid_input", `Proofreading reads at most ${MAX_PROOFREAD_CHARS.toLocaleString("en-US")} characters at once; select a smaller passage.`);
    }

    let suggestions: ProofreadSuggestion[] = [];
    let correctedText: string;
    let changed: boolean;
    let modelNotices: readonly string[] | undefined;

    if (apply && (input.accepted !== undefined || input.correctedText !== undefined)) {
      if (input.accepted !== undefined) {
        const accepted = checkedAcceptedEdits(input.accepted);
        correctedText = applyProofreadEdits(originalText, accepted);
        suggestions = accepted.map((edit, i) => ({
          id: `s-${i + 1}`, category: "clarity", original: edit.original, replacement: edit.replacement, explanation: "Accepted correction.",
        }));
      } else {
        correctedText = input.correctedText!.replace(/\r\n?/g, "\n").trim();
        if (!correctedText) throw new WorkspaceError("invalid_input", "correctedText cannot be empty.");
      }
      changed = correctedText !== originalText;
    } else {
      ({ suggestions, correctedText, changed } = await proofreadDocument(originalText, async part => {
        const answer = await models.generate({
          use: DRAFT_USE,
          output: proofreadModelSchema,
          maxOutputTokens: 4_000,
          async authorize() {
            const now = await documents.find(owner, file.id);
            if (!now) throw new WorkspaceError("forbidden", "The document can no longer be read. Nothing was sent to a model.");
            requireNonProtected(now);
            if (!await documents.allowed(owner, file.id, "edit")) {
              throw new WorkspaceError("forbidden", "Editing this document is no longer allowed.");
            }
          },
          messages: proofreadMessages({ name: file.name, text: part, focus }),
        }, context);
        modelNotices = answer.notices ?? modelNotices;
        return answer.output;
      }));
    }

    if (!preservesFigures(originalText, correctedText)) {
      throw new WorkspaceError("invalid_input", "Proofreading cannot change quantities. Review the source and use a document edit instead.");
    }
    if (!apply || !changed) {
      return {
        applied: false,
        revision,
        changed,
        suggestions,
        correctedText,
        ...together(modelNotices),
      };
    }

    await kit.change(context, "office.doc.proofread", file, nativeDocs, async (api, doc) => {
      if (input.range) {
        revisePassage(doc, input.range, correctedText, revision);
      } else {
        const scratch = `${file.id}-${randomUUID()}`;
        const made = isModern(snapshot)
          ? await newSmartDocument(api, scratch, file.name, correctedText)
          : newDocument(api, scratch, file.name, correctedText);
        await replaceContent(api, doc, made.save());
      }
    }, wantedRev);

    const { revision: afterRevision } = await options.snapshots.read(owner, file.id);
    return {
      applied: true,
      revision: afterRevision,
      changed,
      suggestions,
      correctedText,
      ...together(modelNotices),
    };
  });

  // ---------------------------------------------------------------------------
  // 5. Condense a document — office.doc.condense (SAI-006)
  // ---------------------------------------------------------------------------
  const docCondense = capability<{
    id: string; expectedRevision?: number; range?: DocumentRange; style?: CondenseStyle;
    maxWords?: number; instructions?: string; apply?: boolean; mode?: "insert" | "replace" | "selection";
    beforeParagraph?: string; blocks?: DocBlock[];
  }>({
    ...command, id: "office.doc.condense", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Condenses a doc/smart doc or selected passage into a concise, bulleted or executive summary through `office.draft`, reporting original and condensed word counts. Defaults to apply: false for preview; pass apply: true with mode \"insert\", \"replace\" or \"selection\" (and optional reviewed blocks) to apply at expectedRevision as one collaborative changeset (routed to the caller's worktree under AP5).",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the document." },
        range: documentRangeSchema,
        style: { type: "string", enum: [...condenseStyles], description: "Summary format: concise (default), bullets or executive." },
        maxWords: { type: "integer", minimum: 20, maximum: 2_000, description: "Optional target maximum word count." },
        instructions: { type: "string", maxLength: MAX_EXTRA_INSTRUCTIONS, description: "Optional guidance on what to keep when condensing." },
        apply: { type: "boolean", description: "Whether to write the condensed text into the document. Defaults to false." },
        mode: { type: "string", enum: ["insert", "replace", "selection"], description: "With apply: true, how to write the condensed version. Defaults to selection with a range, otherwise insert." },
        beforeParagraph: { type: "string", minLength: 1, description: "With mode insert: native paragraph ID to insert before." },
        blocks: { type: "array", minItems: 1, maxItems: MAX_BLOCKS, items: docBlockSchema, description: "With apply: true, reviewed condensed blocks from an earlier preview." },
      },
    },
    output: {
      type: "object", required: ["applied", "revision", "originalWords", "condensedWords", "condensed"],
      properties: {
        applied: { type: "boolean" },
        mode: { type: "string", enum: ["insert", "replace", "selection"] },
        revision: { type: "integer" },
        originalWords: { type: "integer" },
        condensedWords: { type: "integer" },
        condensed: {
          type: "object", required: ["blocks", "text"],
          properties: {
            blocks: { type: "array", items: docBlockSchema },
            text: { type: "string" },
          },
        },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply === true;
    const style: CondenseStyle = input.style ?? "concise";
    const mode = input.mode ?? (input.range ? "selection" : "insert");
    if (mode === "selection" && !input.range) {
      throw new WorkspaceError("invalid_input", "Selection mode requires a range.");
    }
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "doc", "smartdoc");
    requireNonProtected(file);
    await requireEditable(context, file, "document");
    const extra = present(input.instructions)?.trim();
    if (extra && extra.length > MAX_EXTRA_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Instructions are at most ${MAX_EXTRA_INSTRUCTIONS} characters long.`);
    }

    const { snapshot, revision } = await options.snapshots.read(owner, file.id);
    const wantedRev = input.range?.revision ?? input.expectedRevision;
    if (wantedRev !== undefined && revision !== wantedRev) {
      throw new WorkspaceError("precondition_failed", "The document changed since condensing started. Request a fresh preview.");
    }
    if (input.range) requireRangeRevision(input.range, revision);

    const originalText = input.range
      ? selectedText(snapshot, input.range)
      : (snapshot === undefined ? "" : textOf(snapshot)).trim();
    if (!originalText) {
      throw new WorkspaceError("invalid_input", `${file.name} has no text to condense.`);
    }
    if (originalText.length > MAX_CONDENSE_CHARS) {
      throw new WorkspaceError("invalid_input", `Condensing reads at most ${MAX_CONDENSE_CHARS.toLocaleString("en-US")} characters at once; select a smaller passage.`);
    }
    const originalWords = wordCount(originalText);

    let condensed: { blocks: DocBlock[]; text: string };
    let modelNotices: readonly string[] | undefined;

    if (apply && input.blocks !== undefined) {
      const blocks = checkedDocBlocks(input.blocks);
      condensed = { blocks, text: blocks.map((b) => b.kind === "heading" ? `${"#".repeat(b.level ?? 2)} ${b.text}` : b.text).join("\n") };
    } else {
      const parts = textParts(originalText, 5500);
      const blocks: DocBlock[] = [];
      for (const part of parts) {
        const answer = await models.generate({
          use: DRAFT_USE,
          output: condenseModelSchema,
          maxOutputTokens: 2_500,
          async authorize() {
            const now = await documents.find(owner, file.id);
            if (!now) throw new WorkspaceError("forbidden", "The document can no longer be read. Nothing was sent to a model.");
            requireNonProtected(now);
            if (!await documents.allowed(owner, file.id, "edit")) {
              throw new WorkspaceError("forbidden", "Editing this document is no longer allowed.");
            }
          },
          messages: condenseMessages({ name: file.name, text: part, style, maxWords: input.maxWords && Math.ceil(input.maxWords / parts.length), instructions: extra }),
        }, context);
        modelNotices = answer.notices ?? modelNotices;
        const parsed = parsedCondense(answer.output);
        if (!parsed) throw new WorkspaceError("unavailable", "The model answered with an empty condensed version. Try again.");
        blocks.push(...parsed.blocks);
      }
      condensed = { blocks, text: docBlocksText(blocks) };
    }

    const condensedWords = wordCount(condensed.text);
    if (!apply) {
      return {
        applied: false,
        revision,
        originalWords,
        condensedWords,
        condensed,
        ...together(modelNotices),
      };
    }

    await kit.change(context, "office.doc.condense", file, nativeDocs, async (api, doc) => {
      if (mode === "selection" && input.range) {
        revisePassage(doc, input.range, condensed.text, revision);
      } else {
        await placeDocBlocks(api, doc, condensed.blocks, mode === "replace" ? "replace" : "insert", input.beforeParagraph);
      }
    }, wantedRev);

    const { revision: afterRevision } = await options.snapshots.read(owner, file.id);
    return {
      applied: true,
      mode,
      revision: afterRevision,
      originalWords,
      condensedWords,
      condensed,
      ...together(modelNotices),
    };
  });

  // ---------------------------------------------------------------------------
  // 6. Isolate an image subject — office.image.isolate (SAI-007)
  // ---------------------------------------------------------------------------
  const isolateReadTarget = { act: "read", resource: "drive.file", target: "id", when: "id" } as const;
  const isolateExportSource = { act: "export", resource: "drive.file", target: "sourceFileId", when: "sourceFileId" } as const;
  const isolateReadAny = { act: "read", resource: "drive.file", unless: "id" } as const;
  const imageIsolate = capability<{
    data?: string; mediaType?: AllowedImageType; sourceFileId?: string; subject?: string;
    shape?: ImageShape; id?: string; expectedRevision?: number;
  }>({
    ...query, id: "office.image.isolate", openWorld: true,
    acts: [isolateReadTarget, isolateExportSource, isolateReadAny],
    description: "Isolates the main subject of a PNG, JPEG or WebP image and removes its background through the organization's `office.imageIsolate` image model, returning a validated transparent PNG preview ready for insertion with `office.doc.image.place` or `office.slide.image.place`. Accepts raw base64 image bytes or a readable non-protected Drive image file ID; refuses unreadable or protected files before calling any model.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        data: { type: "string", minLength: 1, description: "Base64-encoded PNG, JPEG or WebP source image bytes. Omit when passing sourceFileId." },
        mediaType: { type: "string", enum: [...allowedImageTypes], description: "Media type matching `data`." },
        sourceFileId: { type: "string", minLength: 1, description: "Optional Drive file ID of an uploaded PNG, JPEG or WebP image the caller may read." },
        subject: { type: "string", maxLength: MAX_SUBJECT_HINT, description: "Optional hint naming the foreground subject to keep, such as 'red coffee mug'." },
        shape: { type: "string", enum: [...imageShapes], description: "Output aspect shape: square (default), landscape or portrait." },
        id: { ...id, description: "Optional target doc, smartdoc or slide ID to verify access and revision before isolating." },
        expectedRevision: { type: "integer", minimum: 0, description: "With id: exact saved revision of the target document or presentation." },
      },
    },
    output: {
      type: "object", required: ["image"],
      properties: {
        image: {
          type: "object", required: ["data", "mediaType", "width", "height", "hasTransparency", "alt"],
          properties: {
            data: { type: "string", description: "Base64-encoded transparent PNG image bytes." },
            mediaType: { type: "string", enum: [...allowedImageTypes] },
            width: { type: "integer", minimum: 1 },
            height: { type: "integer", minimum: 1 },
            hasTransparency: { type: "boolean", description: "True when the returned PNG carries an alpha channel with transparent pixels." },
            alt: { type: "string", maxLength: MAX_IMAGE_ALT },
          },
        },
        notices,
      },
    },
  }, async (input, context) => {
    if (input.id === undefined && input.expectedRevision !== undefined) {
      throw new WorkspaceError("invalid_input", "expectedRevision belongs to a target file named by id.");
    }
    if ((input.data !== undefined) === (input.sourceFileId !== undefined)) {
      throw new WorkspaceError("invalid_input", "Supply either base64 image data (with mediaType) or a Drive sourceFileId, not both.");
    }
    const owner = callerOf(context);
    let target: Awaited<ReturnType<typeof kit.fileOf>> | undefined;
    if (input.id !== undefined) {
      target = await kit.fileOf(context, input.id, "doc", "smartdoc", "slide");
      requireNonProtected(target);
      const { revision } = await options.snapshots.read(owner, target.id);
      if (input.expectedRevision !== undefined && revision !== input.expectedRevision) {
        throw new WorkspaceError("precondition_failed", "The target file changed. Reload before isolating an image.");
      }
    }

    let sourceBytes: Uint8Array;
    let sourceMediaType: AllowedImageType;
    let sourceFile: Awaited<ReturnType<typeof documents.find>> | undefined;
    if (input.sourceFileId !== undefined) {
      sourceFile = await documents.find(owner, input.sourceFileId);
      if (!sourceFile) {
        throw new WorkspaceError("forbidden", `The image ${input.sourceFileId} cannot be read: there is no file with that id, or you may not read it. Nothing was sent to a model.`);
      }
      requireNonProtected(sourceFile);
      if (!await documents.allowed(owner, sourceFile.id, "export")) {
        throw new WorkspaceError("forbidden", `Exporting ${sourceFile.name} is not allowed. Nothing was sent to a model.`);
      }
      const blob = await documents.bytes?.(owner, sourceFile.id);
      if (!blob || !options.blobs) {
        throw new WorkspaceError("invalid_input", `${sourceFile.name} has no readable image bytes.`);
      }
      const raw = await readStreamBounded(await options.blobs.read(blob.key), MAX_IMAGE_BYTES);
      const valid = validateImageBytes(raw, blob.type, "invalid_input");
      sourceBytes = valid.bytes;
      sourceMediaType = valid.mediaType;
    } else {
      if (!input.mediaType) throw new WorkspaceError("invalid_input", "mediaType is required when passing base64 data.");
      const valid = decodeImageInput(input.data!, input.mediaType);
      sourceBytes = valid.bytes;
      sourceMediaType = valid.mediaType;
    }

    const prompt = buildIsolatePrompt(input.subject);
    const shape: ImageShape = input.shape ?? "square";
    const drawn = await models.draw({
      use: IMAGE_ISOLATE_USE,
      prompt,
      shape,
      sourceImage: { bytes: sourceBytes, mediaType: sourceMediaType },
      transparentBackground: true,
      async authorize() {
        if (target) {
          const now = await documents.find(owner, target.id);
          if (!now) throw new WorkspaceError("forbidden", "The target file can no longer be read. Nothing was sent to a model.");
          requireNonProtected(now);
        }
        if (sourceFile) {
          const now = await documents.find(owner, sourceFile.id);
          if (!now) throw new WorkspaceError("forbidden", `The image ${sourceFile.id} can no longer be read. Nothing was sent to a model.`);
          requireNonProtected(now);
          if (!await documents.allowed(owner, sourceFile.id, "export")) {
            throw new WorkspaceError("forbidden", `Exporting ${now.name} is no longer allowed. Nothing was sent to a model.`);
          }
        }
      },
    }, context);

    const validated = validateIsolatedOutput(drawn.bytes, drawn.mediaType);
    return {
      image: {
        data: Buffer.from(validated.bytes).toString("base64"),
        mediaType: validated.mediaType,
        width: validated.width,
        height: validated.height,
        hasTransparency: validated.hasTransparency,
        alt: isolatedAlt(input.subject, sourceFile?.name ? `${sourceFile.name} (isolated)` : "Isolated subject"),
      },
      ...together(drawn.notices),
    };
  });

  // ---------------------------------------------------------------------------
  // 7. Spreadsheet spelling & proofreading — office.sheet.proofread
  // ---------------------------------------------------------------------------
  const sheetProofreadSuggestionSchema = {
    type: "object", required: ["id", "sheet", "cell", "category", "original", "replacement", "explanation"], additionalProperties: false,
    properties: {
      id: { type: "string" },
      sheet: { type: "string" },
      cell: { type: "string" },
      category: { type: "string", enum: ["spelling", "grammar", "punctuation", "clarity"] },
      original: { type: "string" },
      replacement: { type: "string" },
      explanation: { type: "string" },
    },
  } as const;

  const sheetProofread = capability<{
    id: string; sheet?: string; range?: string; expectedRevision?: number; focus?: string;
    apply?: boolean; accepted?: { sheet?: string; cell: string; original: string; replacement: string }[];
  }>({
    ...command, id: "office.sheet.proofread", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Checks text cells on a spreadsheet worksheet for spelling, grammar, punctuation and clarity issues through `office.draft`, skipping formulas and numbers. Defaults to apply: false for review; pass apply: true with accepted cell corrections to update those cells at expectedRevision.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        sheet: { type: "string", minLength: 1, description: "Worksheet name. Defaults to the first sheet." },
        range: { type: "string", minLength: 2, maxLength: 32, description: "Optional A1 range to check. Defaults to the sheet's used range." },
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the spreadsheet." },
        focus: { type: "string", maxLength: MAX_EXTRA_INSTRUCTIONS, description: "Optional proofreading focus such as spelling or terminology." },
        apply: { type: "boolean", description: "Whether to write accepted corrections into the worksheet. Defaults to false." },
        accepted: {
          type: "array", maxItems: MAX_SUGGESTIONS,
          description: "With apply: true, specific accepted { sheet?, cell, original, replacement } corrections to apply without calling the model again.",
          items: {
            type: "object", required: ["cell", "original", "replacement"], additionalProperties: false,
            properties: {
              sheet: { type: "string", minLength: 1 },
              cell: { type: "string", minLength: 2, maxLength: 16 },
              original: { type: "string", minLength: 1 },
              replacement: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    output: {
      type: "object", required: ["applied", "sheet", "revision", "changed", "suggestions"],
      properties: {
        applied: { type: "boolean" },
        sheet: { type: "string" },
        revision: { type: "integer" },
        changed: { type: "boolean" },
        suggestions: { type: "array", items: sheetProofreadSuggestionSchema },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply === true;
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "sheet");
    requireNonProtected(file);
    await requireEditable(context, file, "spreadsheet");
    const focus = present(input.focus)?.trim();
    if (focus && focus.length > MAX_EXTRA_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Proofreading focus is at most ${MAX_EXTRA_INSTRUCTIONS} characters long.`);
    }

    const { revision } = await options.snapshots.read(owner, file.id);
    if (input.expectedRevision !== undefined && revision !== input.expectedRevision) {
      throw new WorkspaceError("precondition_failed", "The spreadsheet changed since proofreading started. Request a fresh check.");
    }

    const sheetName = present(input.sheet)?.trim();
    const rangeRef = present(input.range)?.trim();
    const read = await kit.read(context, file, workbooks, (_api, workbook) => readSheet(workbook, sheetName, rangeRef));
    const entries = extractSheetTextEntries(read.values, read.range ?? undefined);
    if (!entries.length) {
      return { applied: false, sheet: read.sheet, revision, changed: false, suggestions: [] };
    }

    if (apply && input.accepted?.length) {
      const updates: { sheet: string; cell: string; value: string; original: string; replacement: string }[] = [];
      for (const item of input.accepted) {
        const coord = parseCellCoord(item.cell);
        const normalizedCell = formatCell(coord.row, coord.col);
        const current = entries.find((entry) => entry.cell === normalizedCell);
        if (!current) continue;
        const updated = applyLocalCorrection(current.text, item.original, item.replacement);
        if (!updated) continue;
        current.text = updated;
        updates.push({ sheet: item.sheet?.trim() || read.sheet, cell: normalizedCell, value: updated, original: item.original, replacement: item.replacement });
      }
      if (!updates.length) {
        return { applied: false, sheet: read.sheet, revision, changed: false, suggestions: [] };
      }
      await kit.change(context, "office.sheet.proofread", file, workbooks, async (api, workbook) => {
        for (const edit of updates) await writeRows(api, workbook, edit.sheet, edit.cell, [[edit.value]]);
      }, input.expectedRevision);
      const { revision: afterRevision } = await options.snapshots.read(owner, file.id);
      return {
        applied: true,
        sheet: read.sheet,
        revision: afterRevision,
        changed: true,
        suggestions: updates.map((edit, idx) => ({
          id: `sp-${idx + 1}`,
          sheet: edit.sheet,
          cell: edit.cell,
          category: "spelling" as const,
          original: edit.original,
          replacement: edit.replacement,
          explanation: "Accepted correction.",
        })),
      };
    }

    const body = sheetProofreadBody(entries).slice(0, MAX_PROOFREAD_CHARS);
    let modelNotices: readonly string[] | undefined;
    const reviewed = await proofreadDocument(body, async (part) => {
      const answer = await models.generate({
        use: DRAFT_USE,
        output: proofreadModelSchema,
        maxOutputTokens: 4_000,
        async authorize() {
          const now = await documents.find(owner, file.id);
          if (!now) throw new WorkspaceError("forbidden", "The spreadsheet can no longer be read. Nothing was sent to a model.");
          requireNonProtected(now);
          if (!await documents.allowed(owner, file.id, "edit")) {
            throw new WorkspaceError("forbidden", "Editing this spreadsheet is no longer allowed.");
          }
        },
        messages: proofreadMessages({ name: `${file.name} (${read.sheet})`, text: part, focus }),
      }, context);
      modelNotices = answer.notices ?? modelNotices;
      return answer.output;
    });

    const mapped = mapSheetSuggestions(read.sheet, entries, reviewed.suggestions);
    return {
      applied: false,
      sheet: read.sheet,
      revision,
      changed: mapped.length > 0,
      suggestions: mapped,
      ...together(modelNotices),
    };
  });

  // ---------------------------------------------------------------------------
  // 8. Presentation spelling & proofreading — office.slide.proofread
  // ---------------------------------------------------------------------------
  const slideProofreadSuggestionSchema = {
    type: "object", required: ["id", "slideId", "slideNumber", "elementId", "category", "original", "replacement", "explanation"], additionalProperties: false,
    properties: {
      id: { type: "string" },
      slideId: { type: "string" },
      slideNumber: { type: "integer" },
      elementId: { type: "string" },
      category: { type: "string", enum: ["spelling", "grammar", "punctuation", "clarity"] },
      original: { type: "string" },
      replacement: { type: "string" },
      explanation: { type: "string" },
    },
  } as const;

  const slideProofread = capability<{
    id: string; slideId?: string; expectedRevision?: number; focus?: string;
    apply?: boolean; accepted?: { slideId: string; elementId: string; original: string; replacement: string }[];
  }>({
    ...command, id: "office.slide.proofread", idempotent: false, openWorld: true,
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: "Checks slide text elements and speaker notes in a presentation for spelling, grammar, punctuation and clarity issues through `office.draft`. Defaults to apply: false for review; pass apply: true with accepted corrections to update slide text while preserving formatting and layout.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id,
        slideId: { type: "string", minLength: 1, description: "Optional native slide ID to limit the check to one slide." },
        expectedRevision: { type: "integer", minimum: 0, description: "Exact saved revision of the presentation." },
        focus: { type: "string", maxLength: MAX_EXTRA_INSTRUCTIONS, description: "Optional proofreading focus such as spelling or tone." },
        apply: { type: "boolean", description: "Whether to write accepted corrections into the presentation. Defaults to false." },
        accepted: {
          type: "array", maxItems: MAX_SUGGESTIONS,
          description: "With apply: true, specific accepted { slideId, elementId, original, replacement } corrections to apply without calling the model again.",
          items: {
            type: "object", required: ["slideId", "elementId", "original", "replacement"], additionalProperties: false,
            properties: {
              slideId: { type: "string", minLength: 1 },
              elementId: { type: "string", minLength: 1 },
              original: { type: "string", minLength: 1 },
              replacement: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    output: {
      type: "object", required: ["applied", "revision", "changed", "suggestions"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
        changed: { type: "boolean" },
        suggestions: { type: "array", items: slideProofreadSuggestionSchema },
        notices,
      },
    },
  }, async (input, context) => {
    const apply = input.apply === true;
    const owner = callerOf(context);
    const file = await kit.fileOf(context, input.id, "slide");
    requireNonProtected(file);
    await requireEditable(context, file, "presentation");
    const focus = present(input.focus)?.trim();
    if (focus && focus.length > MAX_EXTRA_INSTRUCTIONS) {
      throw new WorkspaceError("invalid_input", `Proofreading focus is at most ${MAX_EXTRA_INSTRUCTIONS} characters long.`);
    }

    const { revision } = await options.snapshots.read(owner, file.id);
    if (input.expectedRevision !== undefined && revision !== input.expectedRevision) {
      throw new WorkspaceError("precondition_failed", "The presentation changed since proofreading started. Request a fresh check.");
    }

    const targetSlideId = present(input.slideId)?.trim();
    const deck = await kit.read(context, file, presentations, (_api, presentation) => readPresentation(presentation));
    const entries = extractSlideTextEntries(deck, targetSlideId);
    if (!entries.length) {
      return { applied: false, revision, changed: false, suggestions: [] };
    }

    if (apply && input.accepted?.length) {
      const updates: { slideId: string; slideNumber: number; elementId: string; text: string; original: string; replacement: string }[] = [];
      for (const item of input.accepted) {
        const current = entries.find((entry) => entry.slideId === item.slideId && entry.elementId === item.elementId);
        if (!current) continue;
        const updated = applyLocalCorrection(current.text, item.original, item.replacement);
        if (!updated) continue;
        current.text = updated;
        updates.push({
          slideId: item.slideId,
          slideNumber: current.slideNumber,
          elementId: item.elementId,
          text: updated,
          original: item.original,
          replacement: item.replacement,
        });
      }
      if (!updates.length) {
        return { applied: false, revision, changed: false, suggestions: [] };
      }
      await kit.change(context, "office.slide.proofread", file, presentations, (_api, presentation) => {
        for (const edit of updates) {
          if (edit.elementId === SLIDE_NOTES_ELEMENT_ID) {
            changeSlide(presentation, "set_notes", { slide: edit.slideId, text: edit.text });
          } else {
            changeSlide(presentation, "set_text", { slide: edit.slideId, element: edit.elementId, text: edit.text });
          }
        }
      }, input.expectedRevision);
      const { revision: afterRevision } = await options.snapshots.read(owner, file.id);
      return {
        applied: true,
        revision: afterRevision,
        changed: true,
        suggestions: updates.map((edit, idx) => ({
          id: `sl-${idx + 1}`,
          slideId: edit.slideId,
          slideNumber: edit.slideNumber,
          elementId: edit.elementId,
          category: "spelling" as const,
          original: edit.original,
          replacement: edit.replacement,
          explanation: "Accepted correction.",
        })),
      };
    }

    const body = slideProofreadBody(entries).slice(0, MAX_PROOFREAD_CHARS);
    let modelNotices: readonly string[] | undefined;
    const reviewed = await proofreadDocument(body, async (part) => {
      const answer = await models.generate({
        use: DRAFT_USE,
        output: proofreadModelSchema,
        maxOutputTokens: 4_000,
        async authorize() {
          const now = await documents.find(owner, file.id);
          if (!now) throw new WorkspaceError("forbidden", "The presentation can no longer be read. Nothing was sent to a model.");
          requireNonProtected(now);
          if (!await documents.allowed(owner, file.id, "edit")) {
            throw new WorkspaceError("forbidden", "Editing this presentation is no longer allowed.");
          }
        },
        messages: proofreadMessages({ name: file.name, text: part, focus }),
      }, context);
      modelNotices = answer.notices ?? modelNotices;
      return answer.output;
    });

    const mapped = mapSlideSuggestions(entries, reviewed.suggestions);
    return {
      applied: false,
      revision,
      changed: mapped.length > 0,
      suggestions: mapped,
      ...together(modelNotices),
    };
  });

  // Availability gates: each capability obeys its declared models use & AI feature toggle (decision 0054).
  for (const tool of [sheetAiCell, sheetGenerate, sheetRevise, sheetCanvas]) {
    const headless = tool.availability!;
    tool.availability = async (context): Promise<Availability> => {
      const ready = await headless(context);
      return ready.state === "ready" ? models.available(SHEET_AI_USE, context) : ready;
    };
  }
  for (const tool of [docProofread, docCondense, sheetProofread, slideProofread]) {
    const headless = tool.availability!;
    tool.availability = async (context): Promise<Availability> => {
      const ready = await headless(context);
      return ready.state === "ready" ? models.available(DRAFT_USE, context) : ready;
    };
  }
  // Narrow away the collection-level read act when sourceFileId is given so per-file export grants work without an untargeted grant.
  imageIsolate.acts = async (input) => {
    const declared = selectCapabilityActs(imageIsolate.definition.acts, input);
    return typeof input.sourceFileId === "string" && input.sourceFileId.length > 0
      ? declared.filter((act) => act !== isolateReadAny)
      : declared;
  };
  const isolateHeadless = imageIsolate.availability!;
  imageIsolate.availability = async (context): Promise<Availability> => {
    const ready = await isolateHeadless(context);
    return ready.state === "ready" ? models.available(IMAGE_ISOLATE_USE, context) : ready;
  };

  return [sheetAiCell, sheetGenerate, sheetRevise, sheetCanvas, docProofread, docCondense, sheetProofread, slideProofread, imageIsolate];
}
