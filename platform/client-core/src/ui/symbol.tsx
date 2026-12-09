import { forwardRef, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from "react";
import { packIcon } from "../interface";
import { resolveSymbolPath, type SymbolPaths } from "./symbolPaths";

export type { SymbolPaths };
export { resolveSymbolPath };

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  size?: number | string;
  /** Render the solid (FILL=1) variant when available (e.g. active navigation, starred, pinned, product marks). */
  filled?: boolean;
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

/**
 * One Material Symbol as a React component, honoring optical size (opsz 20/24/48), active FILL=1 states,
 * and optional overrides from the installed InterfacePack (`interfaces/google` defaults to Material Symbols).
 */
export function symbol(paths: SymbolPaths): IconComponent {
  const Symbol = forwardRef<SVGSVGElement, IconProps>(function Symbol({ size = 24, filled, fill, color, style, ...rest }, ref) {
    const isFilled = Boolean(filled || (fill && fill !== "none"));
    const Override = packIcon(paths.name);
    if (Override) return <Override ref={ref} size={size} filled={isFilled} color={color} style={style} {...rest}/>;
    return <svg
      ref={ref}
      width={size}
      height={size}
      viewBox="0 -960 960 960"
      fill={color ?? "currentColor"}
      style={style ? { flexShrink: 0, ...style } : { flexShrink: 0 }}
      aria-hidden={rest["aria-label"] ? undefined : true}
      {...rest}
    >
      <path d={resolveSymbolPath(paths, size, isFilled)}/>
    </svg>;
  });
  Symbol.displayName = paths.name;
  return Symbol;
}
