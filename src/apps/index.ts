import { install } from "../platform/apps";
import { setStarterFiles } from "../platform/storage";
import { drive } from "./drive/manifest";
import { office } from "./office/manifest";
import { starterFiles } from "./samples";

/*
 * The apps of this workspace, in the order the launcher shows them. This is the one file that names them all:
 * to add an app, give it a folder here with a manifest (src/platform/apps.ts says what a manifest holds) and
 * add it to the list. Apps do not import each other; what two apps both need belongs in src/platform.
 */
install([drive, ...office]);
setStarterFiles(starterFiles);
