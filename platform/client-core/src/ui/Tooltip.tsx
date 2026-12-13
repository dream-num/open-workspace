import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";

export interface TooltipProps {
  content: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  delay?: number;
  children: ReactElement;
}

/** Shared accessible tooltip (U7a) built on Base UI `Tooltip` for hover/focus descriptions and truncated labels. */
export function Tooltip({ content, side = "top", align = "center", delay = 300, children }: TooltipProps) {
  return (
    <BaseTooltip.Provider delay={delay}>
      <BaseTooltip.Root>
        <BaseTooltip.Trigger render={children}/>
        <BaseTooltip.Portal>
          <BaseTooltip.Positioner className="ow-ui-tooltip-positioner" side={side} align={align} sideOffset={6} collisionPadding={8}>
            <BaseTooltip.Popup className="ow-ui-tooltip">{content}</BaseTooltip.Popup>
          </BaseTooltip.Positioner>
        </BaseTooltip.Portal>
      </BaseTooltip.Root>
    </BaseTooltip.Provider>
  );
}
