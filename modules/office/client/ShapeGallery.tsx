import { useMemo } from "react";
import type { Injector } from "@univerjs/core";
import { connectInjector } from "@univerjs/ui";
import { ShapePickerPanel, shapeTypeOptions, type ShapeGroupEnum } from "@univerjs-pro/shape-editor-ui";
import type { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import "./pickers.css";

export interface SelectedShape {
  type: ShapeTypeEnum;
  endArrow?: boolean;
  startArrow?: boolean;
  horizontal?: boolean;
  vertical?: boolean;
}

const nonTextBoxOptions = shapeTypeOptions.filter((option) => !option.horizontal && !option.vertical);

/**
 * Renders Univer Pro's full categorized shape gallery (`ShapePickerPanel`) inside the workspace menu bar's
 * submenu popup, bound to the active editor's DI injector so category names follow the editor's locale.
 */
export function ShapeGallery({ injector, excludeGroups, excludeTextBoxes, onSelect, onClose }: {
  injector: Injector;
  excludeGroups?: ShapeGroupEnum[];
  excludeTextBoxes?: boolean;
  onSelect: (shape: SelectedShape) => void;
  onClose: () => void;
}) {
  const ConnectedPanel = useMemo(() => connectInjector(ShapePickerPanel, injector), [injector]);
  return <div className="office-shape-gallery" onMouseDown={(event) => event.stopPropagation()}>
    <ConnectedPanel
      excludeGroups={excludeGroups}
      options={excludeTextBoxes ? nonTextBoxOptions : undefined}
      scrollContainer="parent"
      onShapeClick={(shape) => {
        onClose();
        onSelect(shape as SelectedShape);
      }}
    />
  </div>;
}
