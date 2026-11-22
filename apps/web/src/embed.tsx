import { createRoot } from "react-dom/client";
import "@fontsource-variable/google-sans";
import "@fontsource-variable/roboto";
import "@open-workspace/interface-google/tokens.css";
import "@open-workspace/client-core/styles.css";
import { EmbeddedFrame } from "@open-workspace/client-core/embed";
import { loadLocale } from "@open-workspace/client-core/i18n";
import "./apps";

const entry = document.documentElement.dataset.entry === "editor" ? "editor" : "picker";
void loadLocale().then(() => createRoot(document.getElementById("root")!).render(<EmbeddedFrame entry={entry}/>));
