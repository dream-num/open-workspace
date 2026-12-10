import { getRichTextEditPath, ICommandService, IPermissionService, IUniverInstanceService, LifecycleService, LifecycleStages, type DocumentDataModel, type Injector } from "@univerjs/core";
import { getDocumentCommentPermission, getDocumentPermissionValue, RichTextEditingMutation } from "@univerjs/docs";
import { prepareDocTextRangeComment } from "@univerjs/docs-thread-comment";
import { AddDocCommentComment, SetActiveCommentOperation, type IAddDocCommentComment } from "@univerjs/preset-docs-thread-comment";
import { UnitAction } from "@univerjs/protocol";

/** The comment author previews the same range decoration the server derives from the accepted thread. */
export function registerCollaborativeDocComment(injector: Injector) {
  const commands = injector.get(ICommandService);
  // The Docs UI plugin registers its composer at Rendered, after the document has mounted.
  void injector.get(LifecycleService).onStage(LifecycleStages.Rendered).then(() => {
    if (commands.disposed() || !commands.hasCommand(AddDocCommentComment.id)) return;
    commands.unregisterCommand(AddDocCommentComment.id);
    commands.registerCommand({
      ...AddDocCommentComment,
      async handler(accessor, params?: IAddDocCommentComment) {
        if (!params) return false;
        const permissions = accessor.get(IPermissionService);
        const { unitId } = params;
        if (getDocumentPermissionValue(permissions, unitId, unitId, UnitAction.Edit)) return AddDocCommentComment.handler(accessor, params);
        if (!getDocumentCommentPermission(permissions, unitId)) return false;
        const prepared = await prepareDocTextRangeComment(accessor, params);
        if (!prepared) return false;
        const { comment, commentMutation, decorationMutationParams } = prepared;
        const added = await commands.executeCommand(commentMutation.id, { ...commentMutation.params, workspaceDocAnchor: true });
        if (!added) return false;
        const { segmentId, actions } = decorationMutationParams;
        const model = accessor.get(IUniverInstanceService).getUnit<DocumentDataModel>(unitId);
        if (!model || !actions) return false;
        const path = getRichTextEditPath(model, segmentId);
        await commands.executeCommand(RichTextEditingMutation.id, {
          unitId, segmentId, actions: [...path, ...actions.slice(1)], textRanges: null, noNeedSetTextRange: true,
        }, { fromCollab: true, onlyLocal: true });
        return commands.executeCommand(SetActiveCommentOperation.id, { unitId, subUnitId: comment.subUnitId, commentId: comment.id });
      },
    });
  }, () => { /* A document closed before it rendered. */ });
}
