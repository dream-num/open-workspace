import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "@open-workspace/client-core/styles.css";
// The product home styles come after the shared rules so that they win over those of equal weight.
import "@open-workspace/client-core/home/home.css";
// The apps install themselves before the first page asks which ones there are.
import "./apps";
import { loadLocale } from "@open-workspace/client-core/i18n";
import { Workspace } from "@open-workspace/client-core/workspace";

// The dictionary of the current language comes first, so the first frame is already in that language. If it
// cannot be fetched the app still starts, in English.
void loadLocale().catch(() => {}).then(() => ReactDOM.createRoot(document.getElementById("root")!).render(<Workspace/>));
