import { createRoot } from "react-dom/client";
import "@fontsource-variable/google-sans";
import "@fontsource-variable/roboto";
import "@open-workspace/interface-google/tokens.css";
import { google } from "@open-workspace/interface-google";
import { followSystemTheme, installPack, loadSkinPart } from "@open-workspace/client-core/interface";
import "@open-workspace/client-core/base.css";
import "@open-workspace/interface-google/skin/controls.css";
import "@open-workspace/interface-google/skin/shell.css";
import { EmbeddedFrame } from "@open-workspace/client-core/embed";
import { loadLocale } from "@open-workspace/client-core/i18n";
import "./apps";

installPack(google);
followSystemTheme();

const entry = document.documentElement.dataset.entry === "editor" ? "editor" : "picker";
void Promise.all([loadLocale(), loadSkinPart("embed")]).then(() => createRoot(document.getElementById("root")!).render(<EmbeddedFrame entry={entry}/>));
