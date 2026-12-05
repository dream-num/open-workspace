import { renderSVG } from "uqr";

/** Render an enrollment URL into a scannable SVG QR code. */
export function renderEnrollmentQrSvg(url: string): string {
  return renderSVG(url, { border: 4 });
}
