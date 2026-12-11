import { ICommandService, IContextService, type LocaleType, type Univer } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import type { ITextWatermarkConfig } from "@univerjs/engine-render";
import type { Locale } from "@open-workspace/client-core/i18n";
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
    async openComment(kind, unitId, subUnitId, threadId) {
      const command = commentPanels[kind];
      if (!command || !service.hasCommand(command)) return false;
      const { ThreadCommentModel } = await import("@univerjs/thread-comment");
      const root = injector.get(ThreadCommentModel).getRootComment(unitId, subUnitId, threadId);
      if (!root || !await service.executeCommand(command)) return false;
      const { ThreadCommentPanelService } = await import("@univerjs/thread-comment-ui");
      injector.get(ThreadCommentPanelService).setActiveComment({ unitId, subUnitId, commentId: root.id });
      return true;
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
