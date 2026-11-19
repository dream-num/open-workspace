import type { LucideIcon } from "lucide-react";
import { forwardRef, type SVGProps } from "react";

interface SymbolProps extends Omit<SVGProps<SVGSVGElement>, "ref"> { size?: number | string; absoluteStrokeWidth?: boolean }

/**
 * One icon of Material Symbols as a component. It takes what the lucide icons it replaced took, so the places
 * that draw icons did not change. A symbol is a filled shape: stroke widths do nothing, and `fill` chooses the
 * solid drawing where the icon has one.
 */
export function symbol(outline: string, solid?: string): LucideIcon {
  const Symbol = forwardRef<SVGSVGElement, SymbolProps>(function Symbol({ size = 24, fill, color, strokeWidth, absoluteStrokeWidth, ...rest }, ref) {
    void strokeWidth; void absoluteStrokeWidth;
    return <svg ref={ref} width={size} height={size} viewBox="0 -960 960 960" fill={color ?? "currentColor"}
      aria-hidden={rest["aria-label"] ? undefined : true} {...rest}>
      <path d={solid && fill && fill !== "none" ? solid : outline}/>
    </svg>;
  });
  return Symbol as unknown as LucideIcon;
}
