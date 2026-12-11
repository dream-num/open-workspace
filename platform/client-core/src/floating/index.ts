/*
 * A window that floats over every other one (CAP-002): the browser's Document Picture-in-Picture, the only way a
 * module opens one (scripts/capture.mjs refuses it anywhere else). Meet draws its call there (MC2), as Google Meet
 * does; a desktop shell may later put a window of its own in its place, as it does for the capture source.
 *
 * The window is a document of its own: the page's stylesheets and the attributes of its root element (theme, language,
 * direction, the pack's tokens) are copied into it when it opens, so that what a module draws there looks as it does in
 * the page. A module draws into `body` with a React portal; React listens for events in a portal's container, so
 * clicks there reach the module's handlers.
 */

interface DocumentPictureInPicture {
  requestWindow(options?: { width?: number; height?: number; disallowReturnToOpener?: boolean; preferInitialWindowPlacement?: boolean }): Promise<Window>;
  readonly window: Window | null;
}

const api = (): DocumentPictureInPicture | undefined =>
  typeof window === "undefined" ? undefined : (window as unknown as { documentPictureInPicture?: DocumentPictureInPicture }).documentPictureInPicture;

export type FloatingProblem = "unsupported" | "refused";

export interface Floating {
  window: Window;
  document: Document;
  /** Closes the window; the module's own state is untouched. */
  close(): void;
  /** Settles when the window closes, by `close` or by the person. */
  closed: Promise<void>;
}

/** Whether a floating window can be opened in this browser (Chrome on a computer, today). */
export const canFloat = (): boolean => Boolean(api());

/** The floating window that is open, if one is. A page has one at a time. */
export const floatingWindow = (): Window | undefined => api()?.window ?? undefined;

/** Copies what the page is styled by into the floating window's document. */
function dress(target: Document) {
  for (const name of target.documentElement.getAttributeNames()) target.documentElement.removeAttribute(name);
  for (const attribute of [...document.documentElement.attributes]) target.documentElement.setAttribute(attribute.name, attribute.value);
  for (const attribute of [...document.body.attributes]) if (attribute.name !== "style") target.body.setAttribute(attribute.name, attribute.value);
  for (const sheet of [...document.styleSheets]) {
    try {
      const style = target.createElement("style");
      style.textContent = [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
      if (sheet.media.mediaText) style.media = sheet.media.mediaText;
      target.head.append(style);
    } catch {
      // A stylesheet of another origin does not show its rules: link to it instead.
      if (!sheet.href) continue;
      const link = target.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      target.head.append(link);
    }
  }
}

/**
 * Opens the floating window, or answers why not. The browser opens one only right after the person acted on the page,
 * or from its own automatic request (`whenAutomatic`); otherwise it refuses.
 */
export async function openFloating(size: { width: number; height: number }): Promise<Floating | { problem: FloatingProblem }> {
  const pictureInPicture = api();
  if (!pictureInPicture) return { problem: "unsupported" };
  let opened: Window;
  try {
    opened = await pictureInPicture.requestWindow({ width: size.width, height: size.height });
  } catch {
    return { problem: "refused" };
  }
  dress(opened.document);
  opened.document.title = document.title;
  // The window says when it goes away; a browser that closes it without a word is noticed within a second.
  const closed = new Promise<void>((resolve) => {
    const gone = () => { clearInterval(look); resolve(); };
    const look = setInterval(() => { if (opened.closed) gone(); }, 1000);
    opened.addEventListener("pagehide", gone, { once: true });
  });
  return { window: opened, document: opened.document, close: () => opened.close(), closed };
}

/**
 * Asks the browser to call `handler` when it would open picture-in-picture by itself, as Chrome does when the person
 * switches tabs during a call and has allowed "Automatic picture-in-picture" for the site. `handler` may open the
 * floating window without a click. Returns how to stop asking.
 */
export function whenAutomatic(handler: () => void): () => void {
  const session = typeof navigator === "undefined" ? undefined : navigator.mediaSession;
  if (!session) return () => {};
  const action = "enterpictureinpicture" as MediaSessionAction;
  try {
    session.setActionHandler(action, handler);
  } catch {
    // A browser that does not know the action has no automatic picture-in-picture.
    return () => {};
  }
  return () => { try { session.setActionHandler(action, null); } catch { /* Gone with the browser's support. */ } };
}
