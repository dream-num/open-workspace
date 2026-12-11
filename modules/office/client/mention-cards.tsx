import { useEffect, useState } from "react";
import { CustomRangeType, isCommentEditorID, IUniverInstanceService, LifecycleService, LifecycleStages, UniverInstanceType, type Workbook, type ICustomRange, type IDisposable, type Injector } from "@univerjs/core";
import { DocCanvasPopManagerService, DocEventManagerService } from "@univerjs/docs-ui";
import { IRenderManagerService, Vector2, type IRender } from "@univerjs/engine-render";
import { getCustomRangePosition, HoverManagerService, SheetCanvasPopManagerService } from "@univerjs/sheets-ui";
import { ComponentManager } from "@univerjs/ui";
import { PersonCard, type RichPersonCard } from "@open-workspace/client-core/people/PersonCard";
import { readCard } from "@open-workspace/client-core/people/directory";
import { officeMentionPerson } from "@open-workspace/core/office-mention";
import { isMentionField } from "./mention-text";

const CARD = "workspace.office.mention-card";

export function watchMentionCards(injector: Injector, file: string, draftPerson?: (range: ICustomRange) => string | undefined) {
  const renders = injector.get(IRenderManagerService);
  const docPopups = injector.get(DocCanvasPopManagerService);
  const subscriptions = new Map<string, { unsubscribe(): void }>();
  let popup: IDisposable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let owner: string | undefined;
  let hitKey: string | undefined;

  function escape(event: KeyboardEvent) {
    if (event.key === "Escape" && popup) close();
  }
  function close() {
    document.removeEventListener("keydown", escape, true);
    clearTimeout(timer);
    owner = undefined;
    hitKey = undefined;
    popup?.dispose();
    popup = undefined;
  }
  function leave(unit: string) {
    if (owner === unit) {
      clearTimeout(timer);
      if (popup) timer = setTimeout(close, 200);
      else close();
    }
  }
  function hover(unit: string, key: string, show: () => IDisposable | null | void) {
    if (owner === unit && hitKey === key) { if (popup) clearTimeout(timer); return; }
    close();
    owner = unit;
    hitKey = key;
    timer = setTimeout(() => {
      popup = show() ?? undefined;
      if (popup) document.addEventListener("keydown", escape, true);
    }, 400);
  }

  function Card({ popup }: { popup: { extraProps: { person: string } } }) {
    const { person } = popup.extraProps;
    const [card, setCard] = useState<RichPersonCard>();
    useEffect(() => {
      let live = true;
      void readCard(person).then((found) => { if (live) setCard(found); });
      return () => { live = false; };
    }, [person]);
    return card ? <div role="dialog" aria-label={card.name} className="office-mention-card" tabIndex={-1}
      onMouseEnter={() => clearTimeout(timer)} onMouseLeave={close} onFocus={() => clearTimeout(timer)}>
      <PersonCard card={card}/>
    </div> : null;
  }
  const registration = injector.get(ComponentManager).register(CARD, Card);
  const options = (person: string) => ({ componentKey: CARD, direction: "vertical" as const, extraProps: { person }, onClickOutside: close });

  function fieldPerson(range: ICustomRange | null | void) {
    if (range && isMentionField(range)) return officeMentionPerson(range.properties?.instruction);
  }
  function listen(render: IRender) {
    if (render.type !== UniverInstanceType.UNIVER_DOC || render.isThumbNail) return;
    const unit = render.unitId;
    const subscription = render.with(DocEventManagerService).hoverCustomRanges$.subscribe((ranges) => {
      for (const { range, segmentId } of ranges) {
        const person = isCommentEditorID(unit) && range.rangeType === CustomRangeType.MENTION
          ? draftPerson?.(range) : fieldPerson(range);
        if (!person) continue;
        hover(unit, `${segmentId}:${range.rangeId}`, () => docPopups.attachPopupToRange({ startOffset: range.startIndex, endOffset: range.endIndex + 1, collapsed: false, segmentId }, options(person), unit));
        return;
      }
      leave(unit);
    });
    subscriptions.get(unit)?.unsubscribe();
    subscriptions.set(unit, subscription);
  }
  // The SDK registers document hover events on the render units at the Rendered stage.
  let stopped = false;
  let created: { unsubscribe(): void } | undefined;
  void injector.get(LifecycleService).onStage(LifecycleStages.Rendered).then(() => {
    if (stopped) return;
    for (const render of renders.getRenderAll().values()) listen(render);
    created = renders.created$.subscribe(listen);
  });
  const disposed = renders.disposed$.subscribe((unit) => {
    subscriptions.get(unit)?.unsubscribe();
    subscriptions.delete(unit);
    if (unit === owner) close();
  });
  const render = renders.getRenderUnitById(file);
  const workbook = injector.get(IUniverInstanceService).getUnit<Workbook>(file, UniverInstanceType.UNIVER_SHEET);
  const canvas = workbook && render?.engine.getCanvasElement();
  let point: Vector2 | undefined;
  const pointer = (event: PointerEvent) => { point = Vector2.FromArray([event.offsetX, event.offsetY]); };
  canvas?.addEventListener("pointermove", pointer, true);
  // Sheets 1.6.0 reports the underlying cell, including overflow, for every pointer move. It resolves
  // hyperlink ranges itself. For a FIELD use the public geometry of the saved custom range.
  const sheet = canvas && render && injector.get(HoverManagerService).currentRichTextNoDistinct$.subscribe((cell) => {
    if (point && cell && cell.unitId === file) {
      const { row, col, subUnitId } = cell;
      const ranges = workbook.getSheetBySheetId(subUnitId)?.getCell(row, col)?.p?.body?.customRanges;
      const viewport = ranges?.length && render.scene.getActiveViewportByCoord(point);
      if (viewport) {
        const scale = render.scene.getAncestorScale();
        const x = point.x / scale.scaleX + viewport.viewportScrollX;
        const y = point.y / scale.scaleY + viewport.viewportScrollY;
        for (const range of ranges!) {
          const person = fieldPerson(range);
          if (!person) continue;
          const hit = getCustomRangePosition(injector, file, subUnitId, row, col, range.rangeId);
          if (hit?.rects?.some((r) => r.left <= x && x <= r.right && r.top <= y && y <= r.bottom)) {
            hover(file, `${subUnitId}:${row}:${col}:${range.rangeId}`, () => injector.get(SheetCanvasPopManagerService).attachPopupToCell(row, col, options(person), file, subUnitId));
            return;
          }
        }
      }
    }
    leave(file);
  });
  return () => {
    stopped = true;
    created?.unsubscribe();
    disposed.unsubscribe();
    canvas?.removeEventListener("pointermove", pointer, true);
    sheet?.unsubscribe();
    for (const subscription of subscriptions.values()) subscription.unsubscribe();
    close();
    registration.dispose();
  };
}
