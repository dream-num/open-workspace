import { useMemo } from "react";
import type { Injector } from "@univerjs/core";
import { connectInjector } from "@univerjs/ui";
import { ShapePickerPanel, type ShapeGroupEnum } from "@univerjs-pro/shape-editor-ui";
import type { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import "./pickers.css";

export interface SelectedShape {
  type: ShapeTypeEnum;
  endArrow?: boolean;
  startArrow?: boolean;
  horizontal?: boolean;
  vertical?: boolean;
}

/**
 * Renders Univer Pro's full categorized shape gallery (`ShapePickerPanel`) inside the workspace menu bar's
 * submenu popup, bound to the active editor's DI injector so category names follow the editor's locale.
 */
export function ShapeGallery({ injector, excludeGroups, onSelect, onClose }: {
  injector: Injector;
  excludeGroups?: ShapeGroupEnum[];
  onSelect: (shape: SelectedShape) => void;
  onClose: () => void;
}) {
  const ConnectedPanel = useMemo(() => connectInjector(ShapePickerPanel, injector), [injector]);
  return <div className="office-shape-gallery" onMouseDown={(event) => event.stopPropagation()}>
    <ConnectedPanel excludeGroups={excludeGroups} scrollContainer="parent" onShapeClick={(shape) => {
      onClose();
      onSelect(shape as SelectedShape);
    }}/>
  </div>;
}
