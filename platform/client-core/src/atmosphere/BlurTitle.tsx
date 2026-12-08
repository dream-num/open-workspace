import { Fragment, type CSSProperties, type ReactNode } from "react";
import "./atmosphere.css";

export interface BlurTitleProps {
  as?: "h1" | "h2" | "h3" | "p";
  /** Plain heading string to reveal word-by-word from blur to crisp focus. */
  text?: string;
  children?: ReactNode;
  className?: string;
}

const MAX_STAGGER_WORDS = 8;

/**
 * Kinetic blur-to-sharp display heading reveal. Preserves exact heading text content and accessible name for
 * assistive tech and automated selectors, and renders immediately sharp with zero motion under reduced motion.
 */
export function BlurTitle({ as: Tag = "h1", text, children, className }: BlurTitleProps) {
  const content = text ?? (typeof children === "string" ? children : undefined);
  const classes = className ? `atmo-blur-title ${className}` : "atmo-blur-title";

  if (!content) {
    return <Tag className={classes}>{children}</Tag>;
  }

  const words = content.split(" ");
  return <Tag className={classes}>
    {words.map((word, index) => (
      <Fragment key={`${index}-${word}`}>
        {index > 0 ? " " : ""}
        <span className="atmo-blur-word" style={{ "--atmo-i": Math.min(index, MAX_STAGGER_WORDS) } as CSSProperties}>
          {word}
        </span>
      </Fragment>
    ))}
  </Tag>;
}
