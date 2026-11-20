import { lazy } from "react";

/** The home page for an app that makes files: templates to start from and the recent files. It loads on first use. */
export const FileAppHome = lazy(() => import("./ProductHome"));
