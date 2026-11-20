import { install } from "@open-workspace/client-core/apps";
import { setStarterFiles } from "@open-workspace/client-core/storage";
import { admin } from "@open-workspace/admin-client";
import { drive } from "@open-workspace/drive-client";
import { office } from "@open-workspace/office-client";
import { starterFiles } from "./samples";

/*
 * The apps of this workspace, in the order the launcher shows them. This is the one file that names them all:
 * to add an app, give its module a `client` folder with a manifest (platform/client-core/src/apps.ts says what a manifest holds) and
 * add it to the list. Modules do not import each other; what two of them both need belongs in platform/client-core/src.
 */
install([drive, ...office, admin]);
setStarterFiles(starterFiles);
