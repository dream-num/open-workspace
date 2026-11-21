import { DocumentFlavor } from "@univerjs/core";
import { createMount } from "./doc";

// Smart Docs is the document editor in the SDK's modern format. The menus and the toolbar are the ones of Docs;
// they leave out what needs pages (footnotes, breaks, headers) and keep what needs a flowing page (columns).
export { menus, toolbar } from "./doc.menus";
export { modes, phone } from "./doc";
export const mount = createMount(DocumentFlavor.MODERN);
