import assert from "node:assert/strict";
import { test } from "node:test";
import { findTooltipControl, findTooltipTarget, isExternallyManagedTooltip, tooltipText, type TooltipElement, type TooltipNode } from "./tooltip.ts";

class FakeText implements TooltipNode {
  readonly nodeType = 3;
  readonly textContent: string;
  readonly firstChild = null;
  nextSibling: TooltipNode | null = null;
  constructor(text: string) { this.textContent = text; }
}

interface FakeDoc {
  body: FakeElement;
  documentElement: FakeElement;
}

class FakeElement implements TooltipElement {
  readonly nodeType = 1;
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly children: TooltipNode[] = [];
  parentElement: FakeElement | null = null;
  ownerDocument: FakeDoc;

  constructor(tag: string, doc: FakeDoc, attrs: Record<string, string> = {}) {
    this.tag = tag.toLowerCase();
    this.ownerDocument = doc;
    for (const [key, value] of Object.entries(attrs)) this.attrs.set(key, value);
  }

  get id(): string { return this.attrs.get("id") ?? ""; }
  get textContent(): string { return this.children.map((c) => c.textContent ?? "").join(""); }
  get firstChild(): TooltipNode | null { return this.children[0] ?? null; }
  nextSibling: TooltipNode | null = null;

  readonly classList = {
    contains: (token: string) => (this.attrs.get("class") ?? "").split(/\s+/).includes(token),
  };

  append(...nodes: TooltipNode[]): this {
    for (const node of nodes) {
      const prev = this.children[this.children.length - 1];
      if (prev && "nextSibling" in prev) (prev as FakeElement | FakeText).nextSibling = node;
      if (node instanceof FakeElement) node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }

  matchesSingle(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === "button") return this.tag === "button";
    if (trimmed === "a[href]") return this.tag === "a" && this.hasAttribute("href");
    if (trimmed === "[data-tooltip]") return this.hasAttribute("data-tooltip");
    if (trimmed === "[data-ow-custom-tooltip]") return this.hasAttribute("data-ow-custom-tooltip");
    if (trimmed === "svg") return this.tag === "svg";
    if (trimmed === "img") return this.tag === "img";
    if (trimmed.startsWith(".")) return this.classList.contains(trimmed.slice(1));
    return false;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSingle(part));
  }

  closest(selector: string): FakeElement | null {
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (!(child instanceof FakeElement)) continue;
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

function makeDoc(htmlClass = ""): FakeDoc {
  const doc = {} as FakeDoc;
  doc.documentElement = new FakeElement("html", doc, htmlClass ? { class: htmlClass } : {});
  doc.body = new FakeElement("body", doc);
  doc.documentElement.append(doc.body);
  return doc;
}

function iconButton(doc: FakeDoc, attrs: Record<string, string>): FakeElement {
  return new FakeElement("button", doc, attrs).append(new FakeElement("svg", doc));
}

test("resolves workspace icon-only controls in light and dark Univer mode", () => {
  const doc = makeDoc("univer-dark");
  const toolbar = new FakeElement("div", doc, { class: "ow-toolbar" });
  const bold = iconButton(doc, { class: "ow-tool", "aria-label": "Bold", title: "Bold" });
  toolbar.append(bold);
  doc.body.append(toolbar);

  assert.equal(isExternallyManagedTooltip(bold), false);
  assert.equal(findTooltipTarget(bold), bold);
  assert.equal(findTooltipTarget(bold.firstChild as FakeElement), bold);
  assert.equal(tooltipText(bold), "Bold");
});

test("skips elements and subtrees opted out via data-ow-custom-tooltip", () => {
  const doc = makeDoc();
  const direct = iconButton(doc, { "aria-label": "Account", "data-ow-custom-tooltip": "" });
  const region = new FakeElement("div", doc, { "data-ow-custom-tooltip": "" });
  const nested = iconButton(doc, { "aria-label": "Nested" });
  region.append(nested);
  doc.body.append(direct, region);

  assert.equal(findTooltipTarget(direct), null);
  assert.equal(findTooltipTarget(nested), null);
});

test("skips Univer editor controls inside .univer-mount and .univer-host", () => {
  const doc = makeDoc();
  const host = new FakeElement("div", doc, { class: "univer-host" });
  const mount = new FakeElement("div", doc, { class: "univer-mount" });
  const floatBar = new FakeElement("div", doc, { "data-doc-float-toolbar": "true" });
  const linkBtn = iconButton(doc, { "data-u-command": "doc.operation.toggle-edit-hyperlink", "aria-label": "添加链接" });
  const colorMoreBtn = iconButton(doc, { "aria-label": "文本背景色 更多" });
  floatBar.append(linkBtn, colorMoreBtn);
  mount.append(floatBar);
  host.append(mount);
  doc.body.append(host);

  assert.equal(findTooltipTarget(linkBtn), null);
  assert.equal(findTooltipTarget(colorMoreBtn), null);

  // MergeReview mounts directly inside `.univer-host` without `.univer-mount`.
  const mergeHost = new FakeElement("div", doc, { class: "office-merge-editor univer-host" });
  const mergeBtn = iconButton(doc, { "aria-label": "Close" });
  mergeHost.append(mergeBtn);
  doc.body.append(mergeHost);
  assert.equal(findTooltipTarget(mergeBtn), null);
});

test("skips Univer controls rendered in body-level portals outside .univer-mount", () => {
  const doc = makeDoc();

  // Radix popover portal (color picker, emoji picker, dropdowns, Base/Board popovers)
  const popper = new FakeElement("div", doc, { "data-radix-popper-content-wrapper": "" });
  const popover = new FakeElement("div", doc, {
    "data-slot": "popover-content",
    class: "data-[state=open]:univer-animate-in univer-z-[1080] univer-rounded-md",
  });
  const popBtn = iconButton(doc, { "aria-label": "Reset color" });
  popover.append(popBtn);
  popper.append(popover);

  // Univer Design Gallery / Popup / RectPopup portal directly under body
  const gallery = new FakeElement("div", doc, { "data-u-comp": "gallery" });
  const galleryBtn = iconButton(doc, { "aria-label": "Zoom in" });
  gallery.append(galleryBtn);

  const popupRoot = new FakeElement("div", doc, { id: "univer-popup-portal-abc123" });
  const popupBtn = iconButton(doc, { "aria-label": "Edit link" });
  popupRoot.append(popupBtn);

  const submenu = new FakeElement("div", doc, { "data-u-context-menu-submenu": "true" });
  const submenuBtn = iconButton(doc, { "aria-label": "More" });
  submenu.append(submenuBtn);

  doc.body.append(popper, gallery, popupRoot, submenu);

  assert.equal(findTooltipTarget(popBtn), null);
  assert.equal(findTooltipTarget(galleryBtn), null);
  assert.equal(findTooltipTarget(popupBtn), null);
  assert.equal(findTooltipTarget(submenuBtn), null);
});

test("expanded triggers stay suppressed via findTooltipControl without showing a popup, and labeled data-tooltip controls resolve", () => {
  const doc = makeDoc();
  const expanded = iconButton(doc, { "aria-label": "Menu", title: "Menu", "aria-expanded": "true" });
  const labeled = new FakeElement("button", doc, { "aria-label": "Save", title: "Save" })
    .append(new FakeElement("svg", doc), new FakeText("Save"));
  const modeTrigger = new FakeElement("button", doc, { "aria-label": "Editing mode", "data-tooltip": "Editing mode" })
    .append(new FakeElement("svg", doc), new FakeText("Editing"));
  const imgIconBtn = new FakeElement("button", doc, { "aria-label": "Ask Copilot", title: "Ask Copilot" })
    .append(new FakeElement("img", doc, { alt: "" }));
  doc.body.append(expanded, labeled, modeTrigger, imgIconBtn);

  assert.equal(findTooltipControl(expanded), expanded);
  assert.equal(findTooltipTarget(expanded), null);
  assert.equal(findTooltipControl(labeled), null);
  assert.equal(findTooltipTarget(labeled), null);
  assert.equal(findTooltipTarget(modeTrigger), modeTrigger);
  assert.equal(tooltipText(modeTrigger), "Editing mode");
  assert.equal(findTooltipTarget(imgIconBtn), imgIconBtn);
  assert.equal(tooltipText(imgIconBtn), "Ask Copilot");
});
