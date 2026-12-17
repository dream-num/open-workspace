import { Popover as BasePopover } from "@base-ui/react/popover";
import type { ReactNode } from "react";

export interface PopoverProps {
  /** For controls rendered in a document picture-in-picture window. */
  ownerDocument?: Document;
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  className?: string;
  children: ReactNode;
}

/** Shared anchored popover (U7a) built on Base UI `Popover`, with automatic viewport collision avoidance. */
export function Popover({
  ownerDocument = typeof document === "undefined" ? undefined : document,
  trigger,
  triggerLabel,
  triggerClassName = "",
  open,
  defaultOpen,
  onOpenChange,
  side = "bottom",
  align = "end",
  sideOffset = 6,
  className = "",
  children,
}: PopoverProps) {
  return (
    <BasePopover.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}>
      <BasePopover.Trigger className={`ow-ui-popover-trigger ${triggerClassName}`.trim()} aria-label={triggerLabel}>
        {trigger}
      </BasePopover.Trigger>
      <BasePopover.Portal container={ownerDocument?.body}>
        <BasePopover.Positioner
          className="ow-ui-popover-positioner"
          positionMethod="fixed"
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionBoundary={ownerDocument?.documentElement}
          collisionPadding={8}
        >
          <BasePopover.Popup className={`ow-ui-popover ${className}`.trim()} aria-label={triggerLabel}>
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
