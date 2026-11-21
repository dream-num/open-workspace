import { createPresetRenderUniver, mountUniverRenderPage } from "@univer-cli/univer-render-page";

/*
 * The page the workspace server opens in a headless browser to draw file covers. It is Univer's own render page
 * with its standard composition: the server passes a file's snapshot in and takes a PNG of the first page out.
 * It is built to dist-render/ and never shown to a person.
 */
const container = document.querySelector<HTMLElement>("#app");
if (container === null) throw new Error("#app is required");

await mountUniverRenderPage({ container, createUniver: createPresetRenderUniver });
