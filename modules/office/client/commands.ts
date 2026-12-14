import { ICommandService, IContextService, LifecycleService, LifecycleStages, type LocaleType, type Univer } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import type { ITextWatermarkConfig } from "@univerjs/engine-render";
import type { Locale } from "@open-workspace/client-core/i18n";
import { filter, firstValueFrom, fromEvent, map, merge, takeUntil, timer } from "rxjs";
import type { CommandBridge } from "./session";

const commentPanels: Record<string, string> = {
  sheet: "sheet.operation.open-comment-panel", doc: "docs.operation.show-comment-panel", smartdoc: "docs.operation.show-comment-panel",
  slide: "slide.operation.open-comment-panel", base: "base.operation.open-comment-panel", board: "board.operation.open-comment-panel",
};

export function commandBridge(univer: Univer): CommandBridge {
  const injector = univer.__getInjector();
  const service = injector.get(ICommandService);
  return {
    has: (id) => service.hasCommand(id),
    execute: (id, params) => service.executeCommand(id, params),
    async threadOfComment(unitId, commentId, signal) {
      const { ThreadCommentModel } = await import("@univerjs/thread-comment");
      if (signal.aborted) return;
      const model = injector.get(ThreadCommentModel);
      const thread = model.getUnit(unitId).find(({ root, children }) => root.id === commentId || children.some(reply => reply.id === commentId));
      if (thread) return { subUnitId: thread.subUnitId, threadId: thread.threadId };
      // On cold opens, check only the updated subunit as each thread arrives.
      return firstValueFrom(model.commentUpdate$.pipe(
        filter(update => update.unitId === unitId),
        map(({ subUnitId }) => {
          const comment = model.getComment(unitId, subUnitId, commentId);
          return comment && { subUnitId, threadId: comment.threadId };
        }),
        filter(Boolean), takeUntil(merge(fromEvent(signal, "abort"), timer(8_000))),
      ), { defaultValue: undefined });
    },
    async openComment(kind, unitId, subUnitId, threadId, locate, signal) {
      const command = commentPanels[kind];
      if (!command || signal?.aborted) return false;
      // Docs, Slides and Boards register their panel commands at the first render.
      if (signal && !service.hasCommand(command)) {
        await firstValueFrom(injector.get(LifecycleService).lifecycle$.pipe(
          filter(stage => stage >= LifecycleStages.Rendered),
          takeUntil(merge(fromEvent(signal, "abort"), timer(8_000))),
        ), { defaultValue: undefined });
      }
      if (signal?.aborted || !service.hasCommand(command)) return false;
      const [{ ThreadCommentModel }, { SetActiveCommentOperation }] = await Promise.all([
        import("@univerjs/thread-comment"), import("@univerjs/thread-comment-ui"),
      ]);
      const model = injector.get(ThreadCommentModel);
      // On a cold open the document can mount before its collaboration comments arrive.
      // Wait for the SDK's own load, never fetch a user-supplied thread outside that document.
      if (signal?.aborted) return false;
      const read = () => model.getRootComment(unitId, subUnitId, threadId);
      const root = read() ?? (signal && await firstValueFrom(model.commentUpdate$.pipe(
        map(read), filter(Boolean), takeUntil(merge(fromEvent(signal, "abort"), timer(8_000))),
      ), { defaultValue: undefined }));
      if (!root || signal?.aborted || (locate && !await locate(root.ref))) return false;
      if (!await service.executeCommand(command)) return false;
      const current = read();
      if (!current || signal?.aborted) return false;
      return service.executeCommand(SetActiveCommentOperation.id, { unitId, subUnitId, commentId: current.id });
    },
    watchActiveComment(listener) {
      let active = true;
      let unsubscribe: (() => void) | undefined;
      void Promise.all([
        import("@univerjs/thread-comment-ui"),
        import("@univerjs/thread-comment"),
      ]).then(([{ ThreadCommentPanelService }, { ThreadCommentModel }]) => {
        if (!active) return;
        const panel = injector.get(ThreadCommentPanelService);
        const model = injector.get(ThreadCommentModel);
        const emit = (info: { unitId: string; subUnitId: string; commentId: string } | null | undefined | void) => {
          if (!info || !info.commentId) {
            listener(null);
            return;
          }
          const comment = model.getComment(info.unitId, info.subUnitId, info.commentId);
          const threadId = comment?.threadId || info.commentId;
          const text = comment?.text?.dataStream?.trim();
          listener({
            unitId: info.unitId,
            subUnitId: info.subUnitId,
            threadId,
            commentId: info.commentId,
            ...(text ? { text } : {}),
          });
        };
        emit(panel.activeCommentId);
        const sub = panel.activeCommentId$.subscribe((info) => emit(info));
        const updateSub = model.commentUpdate$.subscribe(() => emit(panel.activeCommentId));
        unsubscribe = () => {
          sub.unsubscribe();
          updateSub.unsubscribe();
        };
      }).catch(() => {});
      return () => {
        active = false;
        unsubscribe?.();
      };
    },
    async commentOf(card) {
      const { ThreadCommentModel } = await import("@univerjs/thread-comment");
      for (const { unitId, threads } of injector.get(ThreadCommentModel).getAll()) {
        if (!card.startsWith(`${unitId}-`)) continue;
        for (const { root } of threads) {
          if (card !== `${unitId}-${root.subUnitId}-${root.id}`) continue;
          const text = root.text?.dataStream?.trim();
          return { unitId, subUnitId: root.subUnitId, threadId: root.threadId || root.id, commentId: root.id, ...(text ? { text } : {}) };
        }
      }
      return null;
    },
    setContext: (key, value) => injector.get(IContextService).setContextValue(key, value),
  };
}

/**
 * Native editor text follows the mounting client's language. An unavailable plugin translation uses its English text.
 * The workspace language picker independently checks its own reviewed application messages (decision 0009).
 */
const nativePacks = ["en-US", "zh-CN", "ja-JP", "zh-TW", "ko-KR", "fr-FR", "es-ES", "de-DE", "pt-BR", "ar-SA"] as const;
export type PackLanguage = typeof nativePacks[number];
export const packLanguage = (locale: Locale): PackLanguage => nativePacks.find(tag => tag === locale) ?? "en-US";

export function univerLocale(locale: Locale): LocaleType {
  return packLanguage(locale) as LocaleType;
}

/**
 * The watermark control of a session whose Univer registered `UniverWatermarkPlugin` and imported its Facade.
 * The plugin remembers the last watermark per browser, so the shell applies the file's own value on every mount.
 */
export const watermarkControl = (api: FUniver) => (text: string | undefined) => text
  // The Facade fills every other field (size, color, spacing, rotation) from its defaults.
  ? api.addWatermark(api.Enum.IWatermarkTypeEnum.Text, { content: text } as ITextWatermarkConfig)
  : api.deleteWatermark();
