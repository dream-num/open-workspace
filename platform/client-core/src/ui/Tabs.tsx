import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";

export interface TabItem {
  value: string;
  label: ReactNode;
  disabled?: boolean;
  panel?: ReactNode;
}

export interface TabsProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  items: readonly TabItem[];
  "aria-label"?: string;
  className?: string;
}

/** Shared horizontal tabs (U7a) built on Base UI `Tabs`, with roving arrow-key navigation and active underline. */
export function Tabs({ value, defaultValue, onValueChange, items, "aria-label": ariaLabel, className = "" }: TabsProps) {
  return (
    <BaseTabs.Root
      value={value}
      defaultValue={defaultValue}
      onValueChange={onValueChange ? (next) => { if (typeof next === "string") onValueChange(next); } : undefined}
      className={`ow-ui-tabs ${className}`.trim()}
    >
      <BaseTabs.List className="ow-ui-tabs-list" aria-label={ariaLabel}>
        {items.map((item) => (
          <BaseTabs.Tab key={item.value} value={item.value} disabled={item.disabled} className="ow-ui-tab">
            {item.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
      {items.map((item) => item.panel !== undefined && (
        <BaseTabs.Panel key={item.value} value={item.value} className="ow-ui-tabs-panel">
          {item.panel}
        </BaseTabs.Panel>
      ))}
    </BaseTabs.Root>
  );
}
