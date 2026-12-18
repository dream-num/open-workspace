import {
  BuildTextUtils, generateRandomId, getRichTextEditPath, ICommandService, IUniverInstanceService, JSONX,
  LifecycleService, LifecycleStages, MemoryCursor, resolveDocumentParagraphBullet, TextX, TextXActionType,
  UniverInstanceType, UpdateDocsAttributeType,
  type DocumentDataModel, type IAccessor, type Injector, type IParagraph,
} from "@univerjs/core";
import { DocSelectionManagerService, RichTextEditingMutation } from "@univerjs/docs";
import { ChangeListTypeCommand, ListOperationCommand } from "@univerjs/docs-ui";
import type { ITextRangeWithStyle } from "@univerjs/engine-render";
import { planListOperation, type ParagraphSpan } from "./doc-list-plan";

interface ListCommandParams {
  listType: string;
  docRange?: ITextRangeWithStyle[];
}

function buildFilteredListTextX(
  document: DocumentDataModel,
  segmentId: string | undefined,
  paragraphs: readonly ParagraphSpan[],
  dataStream: string,
  listType: string,
  mode: "toggle" | "set",
): TextX | false {
  const snapshot = document.getSnapshot();
  const resolveBullet = (paragraph: IParagraph) => resolveDocumentParagraphBullet(snapshot, paragraph) ?? undefined;
  const plan = planListOperation(paragraphs, dataStream, resolveBullet, listType, mode);
  if (plan.apply.length === 0 && plan.clear.length === 0) return false;

  // When only applying (with no stray empty-line bullets to strip), delegate to Univer's own builder so single-line
  // adjacent list continuation and preset resolution stay identical to upstream behavior.
  if (plan.clear.length === 0) {
    return mode === "toggle"
      ? BuildTextUtils.paragraph.bullet.switch({ paragraphs: plan.apply, listType, document, segmentId })
      : BuildTextUtils.paragraph.bullet.set({ paragraphs: plan.apply, listType, document, segmentId });
  }

  const applyIndices = new Set(plan.apply.map((paragraph) => paragraph.startIndex));
  const combined = [...plan.apply, ...plan.clear].sort((left, right) => left.startIndex - right.startIndex);
  const listId = generateRandomId(6);
  const memoryCursor = new MemoryCursor();
  memoryCursor.reset();
  const textX = new TextX();

  for (const paragraph of combined) {
    const { startIndex } = paragraph;
    const bullet = resolveBullet(paragraph);
    const update: IParagraph = {
      ...paragraph,
      startIndex: 0,
      paragraphStyle: paragraph.paragraphStyle ?? {},
    };
    if (applyIndices.has(startIndex)) {
      update.bullet = {
        nestingLevel: bullet?.nestingLevel ?? 0,
        ...(bullet?.listType === listType && bullet.textStyle ? { textStyle: bullet.textStyle } : {}),
        listType,
        listId,
      };
    } else if (resolveDocumentParagraphBullet(snapshot, { styleId: paragraph.styleId })) {
      update.bullet = null as unknown as IParagraph["bullet"];
    } else {
      delete update.bullet;
    }
    textX.push({ t: TextXActionType.RETAIN, len: startIndex - memoryCursor.cursor });
    textX.push({
      t: TextXActionType.RETAIN,
      len: 1,
      body: { dataStream: "", paragraphs: [update] },
      coverType: UpdateDocsAttributeType.REPLACE,
    });
    memoryCursor.moveCursorTo(startIndex + 1);
  }
  return textX;
}

function executeFilteredList(
  accessor: IAccessor,
  params: ListCommandParams | undefined,
  mode: "toggle" | "set",
): boolean {
  if (!params) return false;
  const selections = accessor.get(DocSelectionManagerService);
  const instances = accessor.get(IUniverInstanceService);
  const commands = accessor.get(ICommandService);
  const document = instances.getCurrentUnitOfType<DocumentDataModel>(UniverInstanceType.UNIVER_DOC);
  const docRanges = params.docRange ?? selections.getDocRanges() ?? [];
  if (!document || docRanges.length === 0) return false;
  const segmentId = docRanges[0].segmentId;
  const body = document.getSelfOrHeaderFooterModel(segmentId)?.getBody();
  const paragraphs = body?.paragraphs ?? [];
  const dataStream = body?.dataStream ?? "";
  if (paragraphs.length === 0) return false;

  const currentParagraphs = BuildTextUtils.range.getParagraphsInRanges(docRanges, paragraphs, dataStream);
  if (currentParagraphs.length === 0) return false;

  const textX = buildFilteredListTextX(document, segmentId, currentParagraphs, dataStream, params.listType, mode);
  if (!textX) return false;

  const jsonX = JSONX.getInstance();
  const path = getRichTextEditPath(document, segmentId);
  return Boolean(commands.syncExecuteCommand(RichTextEditingMutation.id, {
    unitId: document.getUnitId(),
    actions: jsonX.editOp(textX.serialize(), path),
    textRanges: docRanges,
    isEditing: false,
  }));
}

/**
 * Replaces the SDK's list commands once Docs UI has registered them so multi-paragraph selections skip blank lines
 * consistently across the toolbar, top menu bar, keyboard shortcuts and Univer's floating toolbar.
 */
export function registerDocListCommands(injector: Injector) {
  const commands = injector.get(ICommandService);
  let installed = false;
  const install = () => {
    if (installed || commands.disposed()) return;
    if (!commands.hasCommand(ListOperationCommand.id) && !commands.hasCommand(ChangeListTypeCommand.id)) return;
    installed = true;
    if (commands.hasCommand(ListOperationCommand.id)) {
      commands.unregisterCommand(ListOperationCommand.id);
      commands.registerCommand({
        ...ListOperationCommand,
        handler: (accessor, params?: ListCommandParams) => executeFilteredList(accessor, params, "toggle"),
      });
    }
    if (commands.hasCommand(ChangeListTypeCommand.id)) {
      commands.unregisterCommand(ChangeListTypeCommand.id);
      commands.registerCommand({
        ...ChangeListTypeCommand,
        handler: (accessor, params?: ListCommandParams) => executeFilteredList(accessor, params, "set"),
      });
    }
  };
  install();
  if (!installed) {
    void injector.get(LifecycleService).onStage(LifecycleStages.Rendered).then(install, () => {
      /* A document closed before it rendered. */
    });
  }
}
