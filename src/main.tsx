import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "./styles.css";
// The product home styles come after the shared rules so that they win over those of equal weight.
import "./home/home.css";
import { loadLocale } from "./i18n";
import { App } from "./workspace";

// The dictionary of the current language comes first, so the first frame is already in that language. If it
// cannot be fetched the app still starts, in English.
void loadLocale().catch(() => {}).then(() => ReactDOM.createRoot(document.getElementById("root")!).render(<App />));
