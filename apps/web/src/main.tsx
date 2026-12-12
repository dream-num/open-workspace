import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans/index.css";
import "@fontsource-variable/google-sans";
import "@fontsource-variable/roboto";
import "@open-workspace/interface-google/tokens.css";
import { google } from "@open-workspace/interface-google";
import { followSystemTheme, installPack, loadSkinPart } from "@open-workspace/client-core/interface";
// What every pack needs, then the pack's skin: its shared rules, and the products' bar and home pages after them so
// that they win over those of equal weight.
import "@open-workspace/client-core/base.css";
import "@open-workspace/interface-google/skin/controls.css";
import "@open-workspace/interface-google/skin/shell.css";
import "@open-workspace/interface-google/skin/home.css";
// The apps install themselves before the first page asks which ones there are.
import "./apps";
import { publicPageFor } from "@open-workspace/client-core/apps";
import { loadLocale } from "@open-workspace/client-core/i18n";
import { loadWorkspaceLocalization } from "@open-workspace/client-core/localization";
import { Workspace } from "@open-workspace/client-core/workspace";

// The interface pack is installed before anything draws: its frames and arrangements are asked for as pages render.
installPack(google);
followSystemTheme();

// The catalogs of the current language, and English under them, come first, so the first frame is already in that
// language. If they cannot be fetched the app still starts, and shows what it has.
const guestAddress = () => Boolean(publicPageFor(location.hash.slice(1)));
const publicOnEntry = guestAddress();
void Promise.allSettled([loadLocale(), loadSkinPart("panels"), ...(publicOnEntry ? [] : [loadWorkspaceLocalization()])]).then(() => {
  // Back or Forward may have crossed the workspace boundary while localization was in flight.
  if (guestAddress() !== publicOnEntry) { location.reload(); return; }
  ReactDOM.createRoot(document.getElementById("root")!).render(<Workspace/>);
});
