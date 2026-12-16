import type { IResourceImagePayload, IResourceRegistrationInput, IResourceRegistrationOptions } from "@univerjs-pro/resources";
import { translate, type Locale } from "@open-workspace/client-core/i18n";

export interface BoardResourceRegistration {
  input: IResourceRegistrationInput<IResourceImagePayload>;
  options?: IResourceRegistrationOptions;
}

const REGISTRY_ID = "open-workspace-board";

function iconSvg(body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

const ITEMS = [
  {
    id: "cloud",
    groupId: "architecture",
    labelKey: "office.boardResources.cloud",
    keywords: ["cloud", "service", "internet"],
    color: "#2563eb",
    svg: iconSvg('<path d="M18 46h28a10 10 0 0 0 2-19.8A14 14 0 0 0 21 22a11 11 0 0 0-3 24z"/>'),
  },
  {
    id: "database",
    groupId: "architecture",
    labelKey: "office.boardResources.database",
    keywords: ["database", "storage", "sql"],
    color: "#0f766e",
    svg: iconSvg('<ellipse cx="32" cy="16" rx="18" ry="7"/><path d="M14 16v32c0 3.9 8.1 7 18 7s18-3.1 18-7V16"/><path d="M14 32c0 3.9 8.1 7 18 7s18-3.1 18-7"/>'),
  },
  {
    id: "server",
    groupId: "architecture",
    labelKey: "office.boardResources.server",
    keywords: ["server", "node", "api"],
    color: "#334155",
    svg: iconSvg('<rect x="12" y="12" width="40" height="16" rx="4"/><rect x="12" y="36" width="40" height="16" rx="4"/><circle cx="21" cy="20" r="2" fill="currentColor"/><circle cx="21" cy="44" r="2" fill="currentColor"/><path d="M30 20h14M30 44h14"/>'),
  },
  {
    id: "user",
    groupId: "architecture",
    labelKey: "office.boardResources.user",
    keywords: ["user", "person", "actor"],
    color: "#4f46e5",
    svg: iconSvg('<circle cx="32" cy="21" r="10"/><path d="M14 52c0-9.9 8.1-17 18-17s18 7.1 18 17"/>'),
  },
  {
    id: "shield",
    groupId: "architecture",
    labelKey: "office.boardResources.shield",
    keywords: ["security", "shield", "auth"],
    color: "#0369a1",
    svg: iconSvg('<path d="M32 9 14 16v14c0 12.6 7.7 21.8 18 25 10.3-3.2 18-12.4 18-25V16L32 9z"/><path d="m24 31 6 6 11-11"/>'),
  },
  {
    id: "check",
    groupId: "markers",
    labelKey: "office.boardResources.check",
    keywords: ["check", "done", "approved"],
    color: "#16a34a",
    svg: iconSvg('<circle cx="32" cy="32" r="21"/><path d="m22 33 7 7 14-15"/>'),
  },
  {
    id: "alert",
    groupId: "markers",
    labelKey: "office.boardResources.alert",
    keywords: ["warning", "risk", "alert"],
    color: "#d97706",
    svg: iconSvg('<path d="M32 11 54 50H10L32 11z"/><path d="M32 25v12"/><circle cx="32" cy="43" r="1.8" fill="currentColor"/>'),
  },
  {
    id: "flag",
    groupId: "markers",
    labelKey: "office.boardResources.flag",
    keywords: ["flag", "milestone", "goal"],
    color: "#dc2626",
    svg: iconSvg('<path d="M18 54V12"/><path d="M18 14h28l-6 10 6 10H18"/>'),
  },
  {
    id: "lightbulb",
    groupId: "markers",
    labelKey: "office.boardResources.idea",
    keywords: ["idea", "note", "insight"],
    color: "#ca8a04",
    svg: iconSvg('<path d="M23 40a14 14 0 1 1 18 0c-2 2-3 4-3 6H26c0-2-1-4-3-6z"/><path d="M26 52h12"/>'),
  },
  {
    id: "target",
    groupId: "markers",
    labelKey: "office.boardResources.target",
    keywords: ["target", "kpi", "objective"],
    color: "#9333ea",
    svg: iconSvg('<circle cx="32" cy="32" r="21"/><circle cx="32" cy="32" r="12"/><circle cx="32" cy="32" r="4" fill="currentColor"/>'),
  },
] as const;

/** Built-in offline-safe vector resources offered in the Whiteboard Resources panel. */
export function boardResourceRegistrations(locale: Locale): BoardResourceRegistration[] {
  return [{
    input: {
      registryId: REGISTRY_ID,
      defaultLocale: locale,
      groups: [
        { id: "architecture", label: translate("office.boardResources.group.architecture", locale) },
        { id: "markers", label: translate("office.boardResources.group.markers", locale) },
      ],
      resources: ITEMS.map((item, order) => ({
        id: item.id,
        name: translate(item.labelKey, locale),
        groupId: item.groupId,
        keywords: item.keywords,
        order,
        preview: { type: "svgText", value: item.svg },
        payload: {
          type: "image",
          source: { type: "svgText", value: item.svg },
          intrinsicSize: { width: 96, height: 96 },
          storagePolicy: "reference",
          colorEditable: true,
          initialColor: item.color,
        },
      })),
    },
    options: { trusted: true },
  }];
}
