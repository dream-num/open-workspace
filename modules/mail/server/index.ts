import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

/*
 * A person's mail, connected to the mailbox they already have.
 *
 * Planned: the plan is in ../README.md, and the server lists the module without starting it until its first work
 * package gives it something to do. That package removes `state`, names in the manifest what the module needs and
 * provides, declares its settings and capabilities, and writes `start`.
 */
export const mail: ServerModule = {
  manifest: { id: "mail", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
  start() {
    throw new Error("mail is planned and not built yet.");
  },
};
