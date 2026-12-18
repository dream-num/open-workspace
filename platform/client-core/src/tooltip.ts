/*
 * Target eligibility for the global Material Design 3 plain tooltip layer (`TooltipHost.tsx`).
 * Pure DOM-node inspection so it stays decoupled from React and can be unit-tested in Node.
 */

export interface TooltipNode {
  readonly nodeType: number;
  readonly textContent: string | null;
  readonly firstChild: TooltipNode | null;
  readonly nextSibling: TooltipNode | null;
}

export interface TooltipElement extends TooltipNode {
  readonly id: string;
  readonly parentElement: TooltipElement | null;
  readonly ownerDocument?: {
    readonly body: TooltipElement | null;
    readonly documentElement: TooltipElement | null;
  } | null;
  readonly classList: { contains(token: string): boolean };
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  closest(selector: string): TooltipElement | null;
  querySelector(selector: string): TooltipElement | null;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * Matches Univer SDK Tailwind/component classes (`univer-*`, `!univer-*`, `data-[state=open]:univer-*`,
 * `dark:!univer-*`) on Univer controls and body-level Radix/Univer portals.
 */
const UNIVER_CLASS = /(?:^|[\s:!])univer-/;

function hasUniverClass(el: TooltipElement): boolean {
  const cls = el.getAttribute("class");
  return cls ? UNIVER_CLASS.test(cls) : false;
}

/**
 * Whether `el` sits inside a subtree whose tooltips are owned by another UI layer:
 * - Any element or ancestor marked `data-ow-custom-tooltip` (for example `AccountMenu`).
 * - Embedded Univer SDK editors (`.univer-mount`, `.univer-host`) across Docs, Smart Docs, Sheets,
 *   Slides, Base, Board, and PDF.
 * - Univer SDK body-level portals (Radix popovers/dialogs/dropdowns/hover-cards, `.univer-popup`,
 *   galleries, context-menu submenus, floating toolbars, `#univer-popup-portal*`).
 *
 * Stops before `<body>` and `<html>` because Univer toggles `.univer-dark` on `document.documentElement`
 * in dark mode, which must not suppress workspace tooltips.
 */
export function isExternallyManagedTooltip(el: TooltipElement): boolean {
  if (el.closest("[data-ow-custom-tooltip]")) return true;
  const body = el.ownerDocument?.body ?? null;
  const root = el.ownerDocument?.documentElement ?? null;
  for (let cur: TooltipElement | null = el; cur && cur !== body && cur !== root; cur = cur.parentElement) {
    if (
      cur.classList.contains("univer-mount")
      || cur.classList.contains("univer-host")
      || cur.hasAttribute("data-u-comp")
      || cur.hasAttribute("data-u-command")
      || cur.hasAttribute("data-doc-float-toolbar")
      || cur.hasAttribute("data-u-context-menu-submenu")
      || cur.id.startsWith("univer-popup-portal")
      || hasUniverClass(cur)
    ) {
      return true;
    }
  }
  return false;
}

export function hasVisibleText(node: TooltipNode): boolean {
  if (node.nodeType === TEXT_NODE) return Boolean(node.textContent?.trim());
  if (node.nodeType !== ELEMENT_NODE) return false;
  const el = node as TooltipElement;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.classList.contains("sr-only") || el.classList.contains("nt-badge") || el.classList.contains("apps-count")) return false;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (hasVisibleText(child)) return true;
  }
  return false;
}

export function isIconOnlyControl(el: TooltipElement): boolean {
  if (el.hasAttribute("data-tooltip")) return true;
  if (!el.querySelector("svg, img, .cp-face, .avatar, .product-icon")) return false;
  return !hasVisibleText(el);
}

export function tooltipText(el: TooltipElement): string {
  return (
    el.getAttribute("data-tooltip")
    ?? el.getAttribute("data-ow-title")
    ?? el.getAttribute("title")
    ?? el.getAttribute("aria-label")
    ?? ""
  ).trim();
}

/**
 * Resolves the nearest workspace tooltip-managed control regardless of whether its menu/popover is
 * currently expanded (`aria-expanded="true"`), so the host can still suppress native `title`
 * tooltips while the pointer hovers an open trigger.
 */
export function findTooltipControl<E extends TooltipElement>(node: TooltipElement | null): E | null {
  if (!node) return null;
  const el = node.closest("button, a[href], [data-tooltip]") as E | null;
  if (!el) return null;
  if (isExternallyManagedTooltip(el)) return null;
  if (!isIconOnlyControl(el)) return null;
  return tooltipText(el) ? el : null;
}

export function findTooltipTarget<E extends TooltipElement>(node: TooltipElement | null): E | null {
  const el = findTooltipControl<E>(node);
  if (!el) return null;
  if (el.getAttribute("aria-expanded") === "true") return null;
  return el;
}
