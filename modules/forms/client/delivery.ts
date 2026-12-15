import type { DeliveryItem } from "@open-workspace/client-core/apps";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { respondentPath } from "@open-workspace/forms-contracts";
import { formsApi } from "./api";

/** Read current publication state, including the latest live token, when opening the picker from Drive. */
export async function formDelivery(id: string): Promise<DeliveryItem> {
  const result = await formsApi.get(id);
  const form = result.form;
  const published = form?.status === "published" && form.publishing.acceptingResponses;
  return {
    title: form?.title ?? result.respondentForm?.title ?? "",
    file: form && result.canEdit ? await fileAsNow(form.baseFileId) ?? undefined : undefined,
    access: {
      roles: ["viewer", "editor", "manager"],
      labels: {
        viewer: "forms.share.viewer", commenter: "forms.share.commenter",
        editor: "forms.share.editor", manager: "forms.share.manager",
      },
      hints: { viewer: "forms.share.viewerHint", editor: "forms.share.editorHint" },
      initialRole: "viewer",
    },
    publication: {
      reply: published ? respondentPath(form) : result.respondentForm?.acceptingResponses ? "#/forms/" + result.respondentForm.id + "/respond" : undefined,
      manage: "#/forms/" + (form?.id ?? id),
    },
  };
}
