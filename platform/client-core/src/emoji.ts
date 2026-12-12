import type { ComponentType, RefObject } from "react";

export interface EmojiPickerProps {
  trigger: RefObject<HTMLButtonElement | null>;
  onPick(value: string): void;
  onClose(): void;
  /** Prefer the space beside this element when the viewport allows. */
  beside?(button: HTMLButtonElement): Element | null;
  /** Plain text editors cannot represent image tokens as inline drawings. */
  unicodeOnly?: boolean;
}

interface EmojiProvider {
  service: string;
  loadPicker(): Promise<ComponentType<EmojiPickerProps>>;
  loadGlyph(): Promise<ComponentType<{ value: string }>>;
}

// The manifest contributes lazy components. Loading the shell never loads artwork or the catalog.
let provider: EmojiProvider | undefined;
export function registerEmojiProvider(value: EmojiProvider) {
  provider = value;
}

export function emojiProvider(session: { servicesOff?: readonly string[] } | null | undefined) {
  return session && provider && !session.servicesOff?.includes(provider.service) ? provider : undefined;
}
