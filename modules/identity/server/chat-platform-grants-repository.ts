import { token } from "@open-workspace/server-core/module";

export interface PlatformGrantRepository {}
export const PLATFORM_GRANT_REPOSITORY = token<PlatformGrantRepository>("identity.platform-grants-repository", "installation OAuth clients and requested grant items");
