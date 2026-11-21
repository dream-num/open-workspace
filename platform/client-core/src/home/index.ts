import { lazy } from "react";

/** The home page for an app that makes files: templates to start from and the recent files. It loads on first use. */
export const FileAppHome = lazy(() => import("./ProductHome"));

/** The page of an app that is planned and not built yet: what it will do, under the product bar. */
export const PlannedApp = lazy(() => import("./PlannedApp"));
