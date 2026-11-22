import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/google-sans";
import "@fontsource-variable/roboto";
import "@open-workspace/interface-google/tokens.css";
import "@open-workspace/client-core/styles.css";
// The product home styles come after the shared rules so that they win over those of equal weight.
import "@open-workspace/client-core/home/home.css";
// The apps install themselves before the first page asks which ones there are.
import "./apps";
import { loadLocale } from "@open-workspace/client-core/i18n";
import { loadWorkspaceLocalization } from "@open-workspace/client-core/localization";
import { Workspace } from "@open-workspace/client-core/workspace";

// The catalogs of the current language, and English under them, come first, so the first frame is already in that
// language. If they cannot be fetched the app still starts, and shows what it has.
void Promise.allSettled([loadLocale(), loadWorkspaceLocalization()]).then(() => ReactDOM.createRoot(document.getElementById("root")!).render(<Workspace/>));
