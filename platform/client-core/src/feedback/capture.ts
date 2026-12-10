/*
 * Zero-dependency viewport snapshot renderer for the Send Feedback canvas editor (BP82; RD.3).
 *
 * Paints visible workspace layout landmarks, headers, cards, controls, and truncated text onto an
 * HTML5 <canvas> using active GM3 CSS variables so screenshot capture works identically in both
 * real Chrome and headless Playwright with zero external libraries or CORS canvas tainting.
 */

export const FEEDBACK_CANVAS_WIDTH = 960;
export const FEEDBACK_CANVAS_HEIGHT = 540;

export interface FeedbackAnnotation {
  tool: "redact" | "highlight";
  x: number;
  y: number;
  w: number;
  h: number;
}

function cssVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim();
  return value || fallback;
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function isHiddenOrFeedback(el: Element): boolean {
  if (el.closest("[data-feedback-dialog='true']")) return true;
  if (el.closest(".account-panel")) return true;
  const tag = el.tagName;
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "PATH") return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  return false;
}

/**
 * Renders a clean live viewport snapshot onto `canvas` and returns an offscreen copy of the
 * unannotated base snapshot so Undo and Reset can cleanly redraw annotations.
 */
export function captureViewportToCanvas(
  canvas: HTMLCanvasElement,
  sanitizedPagePath: string,
): HTMLCanvasElement {
  const width = FEEDBACK_CANVAS_WIDTH;
  const height = FEEDBACK_CANVAS_HEIGHT;
  canvas.width = width;
  canvas.height = height;

  const base = document.createElement("canvas");
  base.width = width;
  base.height = height;

  const ctx = base.getContext("2d");
  if (!ctx) return base;

  const rootStyle = getComputedStyle(document.documentElement);
  const surface = cssVar(rootStyle, "--ow-color-surface", "#ffffff");
  const surfaceContainer = cssVar(rootStyle, "--ow-color-surface-container", "#f0f4f9");
  const surfaceLow = cssVar(rootStyle, "--ow-color-surface-container-low", "#f8fafd");
  const onSurface = cssVar(rootStyle, "--ow-color-on-surface", "#1f1f1f");
  const onSurfaceVariant = cssVar(rootStyle, "--ow-color-on-surface-variant", "#444746");
  const outlineVariant = cssVar(rootStyle, "--ow-color-outline-variant", "#c4c7c5");
  const primary = cssVar(rootStyle, "--ow-color-primary", "#0b57d0");

  // 1. Background surface
  ctx.fillStyle = surface;
  ctx.fillRect(0, 0, width, height);

  const vw = Math.max(320, window.innerWidth || 1440);
  const vh = Math.max(240, window.innerHeight || 900);
  const scaleX = width / vw;
  const scaleY = height / vh;

  // 2. Paint major layout landmarks first
  const landmarks = document.querySelectorAll("header, nav, aside, main, section, article, [role='banner'], [role='navigation'], [role='main'], table");
  let painted = 0;
  for (const el of landmarks) {
    if (painted >= 90) break;
    if (isHiddenOrFeedback(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 16 || rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
      continue;
    }
    const x = Math.max(0, rect.left * scaleX);
    const y = Math.max(0, rect.top * scaleY);
    const w = Math.min(width - x, rect.width * scaleX);
    const h = Math.min(height - y, rect.height * scaleY);
    if (w < 8 || h < 8) continue;

    const tag = el.tagName;
    if (tag === "HEADER" || el.getAttribute("role") === "banner") {
      ctx.fillStyle = surfaceContainer;
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = outlineVariant;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y + h);
      ctx.lineTo(x + w, y + h);
      ctx.stroke();
    } else if (tag === "NAV" || tag === "ASIDE" || el.getAttribute("role") === "navigation") {
      ctx.fillStyle = surfaceLow;
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = outlineVariant;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, w, h);
    } else {
      ctx.fillStyle = tag === "TABLE" ? surface : surfaceLow;
      roundedRect(ctx, x, y, w, h, 8);
      ctx.fill();
      ctx.strokeStyle = outlineVariant;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    painted += 1;
  }

  // 3. Paint visible headings, buttons, inputs, and leaf text blocks
  const items = document.querySelectorAll("h1, h2, h3, button, a, input, th, td, p, li, label");
  let textCount = 0;
  for (const el of items) {
    if (textCount >= 180) break;
    if (isHiddenOrFeedback(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 8 || rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
      continue;
    }
    const x = rect.left * scaleX;
    const y = rect.top * scaleY;
    const w = rect.width * scaleX;
    const h = rect.height * scaleY;
    const tag = el.tagName;

    if (tag === "BUTTON" || tag === "INPUT") {
      ctx.fillStyle = tag === "BUTTON" ? surfaceContainer : surface;
      roundedRect(ctx, x, y, Math.max(12, w), Math.max(10, h), 6);
      ctx.fill();
      ctx.strokeStyle = outlineVariant;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const rawText = tag === "INPUT"
      ? ((el as HTMLInputElement).placeholder || "")
      : (el.textContent || "");
    const text = rawText.replace(/\s+/g, " ").trim();
    if (!text) continue;
    // Avoid double-painting huge container text when children already paint it.
    if (el.children.length > 2 && tag !== "BUTTON" && tag !== "A" && !tag.startsWith("H")) continue;

    const isHeading = tag === "H1" || tag === "H2" || tag === "H3";
    const fontSize = tag === "H1" ? 16 : tag === "H2" ? 13 : isHeading ? 11.5 : 10;
    ctx.font = `${isHeading ? "600" : "400"} ${fontSize}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = isHeading ? onSurface : tag === "A" ? primary : onSurfaceVariant;
    ctx.textBaseline = "middle";
    const maxChars = Math.max(4, Math.floor((w - 8) / (fontSize * 0.56)));
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
    ctx.fillText(clipped, x + 4, y + Math.min(h / 2, fontSize + 2), Math.max(16, w - 8));
    textCount += 1;
  }

  // 4. Subtle footer stamp showing the sanitized route (never includes query params or user info)
  ctx.fillStyle = surfaceContainer;
  ctx.fillRect(0, height - 26, width, 26);
  ctx.strokeStyle = outlineVariant;
  ctx.beginPath();
  ctx.moveTo(0, height - 26);
  ctx.lineTo(width, height - 26);
  ctx.stroke();
  ctx.font = "500 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = onSurfaceVariant;
  ctx.textBaseline = "middle";
  ctx.fillText(`Open Workspace · ${sanitizedPagePath}`, 12, height - 13, width - 24);

  renderSnapshotWithAnnotations(canvas, base, [], undefined);
  return base;
}

/** Redraws the base snapshot plus every completed annotation and an optional active drag rectangle. */
export function renderSnapshotWithAnnotations(
  canvas: HTMLCanvasElement,
  base: HTMLCanvasElement | null,
  annotations: readonly FeedbackAnnotation[],
  active?: FeedbackAnnotation,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (base) {
    ctx.drawImage(base, 0, 0, canvas.width, canvas.height);
  }
  const all = active ? [...annotations, active] : annotations;
  for (const item of all) {
    const rx = Math.min(item.x, item.x + item.w);
    const ry = Math.min(item.y, item.y + item.h);
    const rw = Math.max(14, Math.abs(item.w));
    const rh = Math.max(14, Math.abs(item.h));
    if (item.tool === "redact") {
      ctx.fillStyle = "#000000";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1;
      ctx.strokeRect(rx + 0.5, ry + 0.5, rw - 1, rh - 1);
    } else {
      ctx.fillStyle = "rgba(251, 188, 4, 0.36)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#f9ab00";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(rx, ry, rw, rh);
    }
  }
}
