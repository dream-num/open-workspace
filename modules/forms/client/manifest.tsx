import { lazy } from "react";
import type { AppManifest, MiniatureProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { FORM_KIND, FORM_RESOURCE_TYPE, type FormDefinition } from "@open-workspace/forms-contracts";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-mark.svg?no-inline";

const FormsMark = artworkIcon(sprite, "app-forms");

registerMessages("forms", {
  "en-US": () => import("./messages"),
  "zh-CN": () => import("./messages.zh-CN"),
});

const templateColors: Record<string, [string, string]> = {
  "event-registration": ["#673ab7", "#f0ebf8"],
  "customer-feedback": ["#00897b", "#e0f2f1"],
  "expense-request": ["#1a73e8", "#e8f0fe"],
  "knowledge-quiz": ["#e37400", "#fef7e0"],
  "employee-pulse": ["#8430ce", "#f3e8fd"],
};

function FormMiniature({ templateId }: MiniatureProps) {
  const [accent, bg] = templateColors[templateId ?? ""] ?? ["#673ab7", "#f0ebf8"];
  return (
    <svg viewBox="0 0 160 120" width="100%" height="100%" aria-hidden preserveAspectRatio="xMidYMid slice">
      <rect width="160" height="120" fill={bg} />
      <rect x="20" y="14" width="120" height="28" rx="6" fill="#ffffff" />
      <rect x="20" y="14" width="120" height="7" rx="3" fill={accent} />
      <rect x="30" y="28" width="64" height="5" rx="2" fill="#5f6368" opacity=".7" />
      <rect x="20" y="50" width="120" height="26" rx="6" fill="#ffffff" />
      <circle cx="33" cy="63" r="4" fill="none" stroke={accent} strokeWidth="2" />
      <rect x="43" y="60" width="76" height="5" rx="2" fill="#dadce0" />
      <rect x="20" y="84" width="120" height="24" rx="6" fill="#ffffff" />
      <rect x="29" y="92" width="8" height="8" rx="2" fill="none" stroke={accent} strokeWidth="2" />
      <rect x="43" y="94" width="62" height="5" rx="2" fill="#dadce0" />
    </svg>
  );
}

export const forms: AppManifest = {
  id: "forms",
  name: "Forms",
  color: "#7746c0",
  icon: FormsMark,
  Page: lazy(() => import("./FormsApp")),
  publicPage: { path: "public-forms", Page: lazy(() => import("./PublicForm")) },
  kinds: [
    {
      id: FORM_KIND,
      delivery: async id => (await import("./delivery")).formDelivery(id),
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
