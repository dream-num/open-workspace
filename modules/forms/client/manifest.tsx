import { lazy, Suspense } from "react";
import type { AppManifest, MiniatureProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { FORM_KIND, FORM_RESOURCE_TYPE, type FormDefinition } from "@open-workspace/forms-contracts";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";

const FormsMark = artworkIcon(sprite, "app-forms");

registerMessages("forms", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const TemplatePreview = lazy(() => import("./TemplatePreview"));

function FormMiniature(props: MiniatureProps) {
  return <Suspense fallback={<LoadingBar/>}><TemplatePreview {...props} /></Suspense>;
}

export const forms: AppManifest = {
  id: "forms",
  notificationFeed: { sources: [{ app: "forms" }] },
  name: "Forms",
  color: "#7746c0",
  icon: FormsMark,
  Page: lazy(() => import("./FormsApp")),
  publicPage: { path: "public-forms", Page: lazy(() => import("./PublicForm")) },
  kinds: [
    {
      id: FORM_KIND,
      label: "Form",
      plural: "Forms",
      title: "Untitled form",
      color: "#7746c0",
      icon: FormsMark,
      frame: "page",
      create: async ({ parentId, name, templateId }) => {
        const created = await callCapability<FormDefinition>("forms.form.create", {
          title: name,
          folder: parentId,
          ...(templateId ? { templateId } : {}),
        });
        return {
          id: created.fileId,
          kind: FORM_KIND,
          name: created.title,
          parentId,
          createdAt: created.createdAt,
          modifiedAt: created.updatedAt,
          ...(templateId ? { templateId } : {}),
        };
      },
      View: lazy(() => import("./FormFileView")),
      Miniature: FormMiniature,
      SavedCover: lazy(() => import("./FormCover")),
      templates: [
        { id: "event-registration", name: "Event registration", subtitle: "Events" },
        { id: "customer-feedback", name: "Customer feedback", subtitle: "Feedback" },
        { id: "expense-request", name: "Expense & purchase order", subtitle: "Operations" },
        { id: "knowledge-quiz", name: "Knowledge assessment quiz", subtitle: "Quiz" },
        { id: "employee-pulse", name: "Anonymous employee pulse", subtitle: "HR" },
      ],
    },
  ],
  resourceLinks: [
    {
      module: "forms",
      patterns: [
        "#/forms/:form/edit",
        "#/forms/:form/respond",
        "#/forms/:form/responses",
        "#/forms/:form/settings",
        "#/forms/:form",
      ],
      types: [FORM_RESOURCE_TYPE],
      idParam: "form",
    },
  ],
};
