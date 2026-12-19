import { useState, type KeyboardEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import "./pickers.css";

const MIN_COLS = 11;
const MIN_ROWS = 5;
const MAX_COLS = 20;
const MAX_ROWS = 20;

/**
 * Interactive table dimension picker matching Google Docs' Insert › Table submenu:
 * starts at 11 × 5, expands dynamically up to 20 × 20 as the pointer approaches the edges,
 * and shows the live `cols × rows` (or `rows × cols`) size below the grid.
 */
export function TableGridPicker({ onSelect, onClose }: {
  onSelect: (rows: number, cols: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [hover, setHover] = useState({ rows: 1, cols: 1 });
  const visibleCols = Math.min(MAX_COLS, Math.max(MIN_COLS, hover.cols + 1));
  const visibleRows = Math.min(MAX_ROWS, Math.max(MIN_ROWS, hover.rows + 1));

  function commit(rows: number, cols: number) {
    onClose();
    onSelect(rows, cols);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setHover((current) => ({ rows: current.rows, cols: Math.min(MAX_COLS, current.cols + 1) }));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setHover((current) => ({ rows: current.rows, cols: Math.max(1, current.cols - 1) }));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setHover((current) => ({ rows: Math.min(MAX_ROWS, current.rows + 1), cols: current.cols }));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHover((current) => ({ rows: Math.max(1, current.rows - 1), cols: current.cols }));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      commit(hover.rows, hover.cols);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  }

  return <div className="office-table-picker" role="grid" aria-label={t("office.tablePicker.label")} tabIndex={0} onKeyDown={onKeyDown}>
    <div className="office-table-grid" style={{ gridTemplateColumns: `repeat(${visibleCols}, 16px)` }}>
      {Array.from({ length: visibleRows }, (_, r) => {
        const row = r + 1;
        return Array.from({ length: visibleCols }, (_, c) => {
          const col = c + 1;
          const selected = row <= hover.rows && col <= hover.cols;
          return <button key={`${row}-${col}`} type="button" className="office-table-cell"
            data-selected={selected ? "true" : "false"} data-row={row} data-col={col}
            aria-label={`${col} × ${row}`} tabIndex={-1}
            onMouseEnter={() => setHover({ rows: row, cols: col })}
            onFocus={() => setHover({ rows: row, cols: col })}
            onClick={() => commit(row, col)}/>;
        });
      })}
    </div>
    <div className="office-table-size" aria-live="polite">{hover.cols} × {hover.rows}</div>
  </div>;
}
