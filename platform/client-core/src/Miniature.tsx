import type { CSSProperties, ReactNode } from "react";
import { kindById, type MiniatureProps } from "./apps";
import type { Kind } from "./model";
import { File } from "./ui/icons";

/** The miniature of a kind that draws none of its own: the kind's icon on an empty canvas, in the kind's color. */
export function PlainMiniature({ kind, children }: { kind: Kind; children?: ReactNode }) {
  const known = kindById(kind);
  const Icon = known?.icon ?? File;
  return <span className="ph-thumb" style={{ "--product": known?.color } as CSSProperties} aria-hidden>
    <span className="ph-thumb-plain"><Icon strokeWidth={1.2}/>{children}</span>
  </span>;
}

/**
 * A small picture of a file or a template for a list, drawn from what the catalog knows without opening
 * anything. It fills its parent, which sets the proportions.
 */
export function Miniature(props: MiniatureProps) {
  const Drawn = kindById(props.kind)?.Miniature;
  return Drawn ? <Drawn {...props}/> : <PlainMiniature kind={props.kind}/>;
}
