import { Popover as Base } from "@base-ui/react/popover";
import { useRef, useState, type ReactNode } from "react";

/*
 * The layers that open over a page: popover menus now, built on Base UI, which positions them inside the
 * window, moves the focus in and back, and closes them on Escape or a click elsewhere. Base UI is too large
 * for the script every visit starts with, so this file is a chunk of its own. shell.tsx starts loading it
 * alongside the first page and shows a plain button in the meantime.
 */

export interface PopoverProps {
  icon: ReactNode;
  label: string;
  children: ReactNode;
  className?: string;
  title?: string;
  /** Which edge of the button the menu lines up with. The end, where most of these buttons sit, is the default. */
  align?: "start" | "center" | "end";
  /** The gap between the button and the menu. */
  offset?: number;
  /** Set when the button was pressed before this file had loaded: the menu then opens as soon as it has. */
  startOpen?: boolean;
}

export function PopoverMenu({ icon, label, children, className = "", title, align = "end", offset = 5, startOpen }: PopoverProps) {
  const [open, setOpen] = useState(Boolean(startOpen));
  const holder = useRef<HTMLSpanElement>(null);
  return <Base.Root open={open} onOpenChange={setOpen}>
    <span ref={holder} className={`popover ${open ? "open" : ""} ${className}`}>
      <Base.Trigger className="popover-trigger" aria-label={label} title={title ?? label}>{icon}</Base.Trigger>
      {/* The menu stays inside its holder, so the styles a page gives its own menus keep applying. */}
      <Base.Portal container={holder}>
        <Base.Positioner className="popover-positioner" side="bottom" align={align} sideOffset={offset} collisionPadding={8}>
          <Base.Popup className="popover-items" aria-label={label} onClick={(event) => {
            // Choosing something closes the menu, whatever the entry does.
            if ((event.target as HTMLElement).closest("button, a")) setOpen(false);
          }}>{children}</Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </span>
  </Base.Root>;
}
