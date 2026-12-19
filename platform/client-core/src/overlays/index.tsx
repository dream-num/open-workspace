import { Dialog } from "@base-ui/react/dialog";
import { Popover as Base } from "@base-ui/react/popover";
import { Activity, Fragment, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { usePopoverPlacement } from "./placement";

/*
 * The layers that open over a page: popover menus and dialogs, built on Base UI, which positions them inside
 * the window, moves the focus in and back, and closes them on Escape or a click elsewhere. Base UI is too large
 * for the script every visit starts with, so this file is a chunk of its own. shell.tsx starts loading it
 * alongside the first page and shows a plain button in the meantime.
 */

export interface PopoverProps {
  icon: ReactNode;
  label: string;
  focus?: RefObject<HTMLElement | null>;
  children: ReactNode;
  className?: string;
  title?: string;
  /** Suppresses the native title and global plain tooltip when the trigger renders its own rich hover tooltip. */
  customTooltip?: boolean;
  /** Optional rich tooltip rendered inside the popover wrapper alongside the trigger. */
  tooltip?: ReactNode;
  /** ID of the visible tooltip element, wired to `aria-describedby` on the trigger while shown. */
  describedBy?: string;
  /** Notifies the caller whenever the popover opens or closes. */
  onOpenChange?: (open: boolean) => void;
  onTriggerPointerEnter?: (event: PointerEvent<HTMLButtonElement>) => void;
  onTriggerPointerLeave?: (event: PointerEvent<HTMLButtonElement>) => void;
  onTriggerPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
  onTriggerFocus?: (event: FocusEvent<HTMLButtonElement>) => void;
  onTriggerBlur?: (event: FocusEvent<HTMLButtonElement>) => void;
  /** Which edge of the button the menu lines up with. The end, where most of these buttons sit, is the default. */
  align?: "start" | "center" | "end";
  /** The gap between the button and the menu. */
  offset?: number;
  /** How far the menu's edge stands in from the button's edge it lines up with. */
  inset?: number;
  /** Set when the button was pressed before this file had loaded: the menu then opens as soon as it has. */
  startOpen?: boolean;
  /** Preserve expensive artwork between visits, disconnecting subscriptions while the popup is hidden. */
  retainContents?: boolean;
}

export function PopoverMenu({
  icon, label, focus, children, className = "", title, customTooltip, tooltip, describedBy, onOpenChange,
  onTriggerPointerEnter, onTriggerPointerLeave, onTriggerPointerDown, onTriggerFocus, onTriggerBlur,
  align = "end", offset = 5, inset = 0, startOpen, retainContents,
}: PopoverProps) {
  const [open, setOpen] = useState(Boolean(startOpen));
  const [opening, setOpening] = useState(0);
  const placement = usePopoverPlacement();
  // Callback ref state ensures Base.Portal always mounts inside the `.popover` span even on initial `startOpen=true`
  // renders (before a mutable ref would be attached), keeping scoped `.popover.apps` / `.popover.account` skin rules intact.
  const [holder, setHolder] = useState<HTMLSpanElement | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    if (startOpen) onOpenChangeRef.current?.(true);
  }, [startOpen]);
  const handleOpenChange = (next: boolean) => {
    // A menu like Account must refresh even if it reopens before Base UI unmounts the fading panel.
    if (next && !open && !retainContents) setOpening(value => value + 1);
    setOpen(next);
    onOpenChange?.(next);
  };
  return <Base.Root open={open} onOpenChange={handleOpenChange}>
    <span ref={setHolder} className={`popover ${open ? "open" : ""} ${className}`}>
      <Base.Trigger
        className="popover-trigger"
        aria-label={label}
        aria-describedby={describedBy}
        data-tooltip={customTooltip ? undefined : title}
        data-ow-custom-tooltip={customTooltip ? "" : undefined}
        onPointerEnter={onTriggerPointerEnter}
        onPointerLeave={onTriggerPointerLeave}
        onPointerDown={onTriggerPointerDown}
        onFocus={onTriggerFocus}
        onBlur={onTriggerBlur}
      >{icon}</Base.Trigger>
      {tooltip}
      {/* The menu stays inside its holder, so the styles a page gives its own menus keep applying.
       * Fixed positioning keeps the unpositioned popup at the viewport origin instead of extending
       * document scrollWidth past the right edge of the page when the trigger sits at the end of a header. */}
      {holder && <Base.Portal container={holder} keepMounted={retainContents}>
        <Base.Positioner
          className="popover-positioner"
          positionMethod="fixed"
          side={placement.side ?? "bottom"}
          align={placement.align ?? align}
          sideOffset={placement.offset ?? offset}
          alignOffset={inset}
          collisionBoundary={typeof document !== "undefined" ? document.documentElement : undefined}
          collisionPadding={8}
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
        >
          <Base.Popup
            className="popover-items"
            initialFocus={focus}
            aria-label={open ? label : undefined}
            inert={!open}
            onClick={(event) => {
              // Choosing something closes the menu, whatever the entry does.
              if ((event.target as HTMLElement).closest("button, a")) handleOpenChange(false);
            }}
            render={retainContents ? ({ children: content, ...props }, state) => (
              // Keep the artwork in place until the panel finishes fading, then suspend its subscriptions.
              <div {...props}>
                <Activity mode={state.open || state.transitionStatus === "ending" ? "visible" : "hidden"}>{content}</Activity>
              </div>
            ) : undefined}
          ><Fragment key={opening}>{children}</Fragment></Base.Popup>
        </Base.Positioner>
      </Base.Portal>}
    </span>
  </Base.Root>;
}

export interface ModalProps {
  className?: string;
  /** The id of the element that names the dialog. */
  labelledBy: string;
  onClose: () => void;
  /** What has the focus when the dialog opens. Without it the first field or button does. */
  focus?: RefObject<HTMLElement | null>;
  /** Where the dialog is drawn: an element of the page that opened it, so that page's colors and type apply. */
  place: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/** A dialog over a dimmed page. Escape and a click on the dimmed part close it. */
export function ModalDialog({ className = "", labelledBy, onClose, focus, place, children }: ModalProps) {
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Dialog.Portal container={place}>
      <Dialog.Backdrop className="app-dialog-backdrop"/>
      <Dialog.Popup className={`app-dialog ${className}`} aria-labelledby={labelledBy} initialFocus={focus}>{children}</Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
