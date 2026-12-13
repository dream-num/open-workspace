import { createContext, useContext, type ReactNode } from "react";

export interface PopoverPlacementOptions {
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  offset?: number;
}

const PopoverPlacementContext = createContext<PopoverPlacementOptions>({});

/** Reads frame-level popover anchor defaults (for example rail-footer popovers opening to the right of a vertical rail). */
export function usePopoverPlacement(): PopoverPlacementOptions {
  return useContext(PopoverPlacementContext);
}

/** Provides default popover placement for triggers rendered inside a shell region such as a vertical rail footer. */
export function PopoverPlacement({ side, align, offset, children }: PopoverPlacementOptions & { children: ReactNode }) {
  return <PopoverPlacementContext.Provider value={{ side, align, offset }}>{children}</PopoverPlacementContext.Provider>;
}
