import { Menu as BaseMenu } from "@base-ui/react/menu";
import type { ReactNode } from "react";
import type { IconComponent } from "./symbol";

export type MenuEntry =
  | {
    id: string;
    label: ReactNode;
    icon?: IconComponent;
    disabled?: boolean;
    danger?: boolean;
    onSelect: () => void;
  }
  | { id: string; separator: true };

export interface MenuProps {
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  entries: readonly MenuEntry[];
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  sideOffset?: number;
  className?: string;
}

/** Shared action menu (U7a) built on Base UI `Menu`, with roving keyboard navigation and type-ahead. */
export function Menu({
  trigger,
  triggerLabel,
  triggerClassName = "",
  entries,
  align = "end",
  side = "bottom",
  sideOffset = 6,
  className = "",
}: MenuProps) {
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger className={`ow-ui-menu-trigger ${triggerClassName}`.trim()} aria-label={triggerLabel}>
        {trigger}
      </BaseMenu.Trigger>
      <BaseMenu.Portal>
        <BaseMenu.Positioner
          className="ow-ui-menu-positioner"
          positionMethod="fixed"
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
        >
          <BaseMenu.Popup className={`ow-ui-menu ${className}`.trim()}>
            {entries.map((entry) => {
              if ("separator" in entry) return <BaseMenu.Separator key={entry.id} className="ow-ui-menu-sep"/>;
              const Icon = entry.icon;
              return (
                <BaseMenu.Item
                  key={entry.id}
                  className="ow-ui-menu-item"
                  disabled={entry.disabled}
                  data-tone={entry.danger ? "danger" : undefined}
                  onClick={entry.onSelect}
                >
                  {Icon && <Icon size={18} aria-hidden/>}
                  <span>{entry.label}</span>
                </BaseMenu.Item>
              );
            })}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}
