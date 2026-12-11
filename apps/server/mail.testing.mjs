import { addMailTest as provision, startMailTest as start } from "./bin/mail.mjs";
export { recoveryAdmin, releaseUrl, STALWART, waitForMailTest, waitForOwnedMail } from "./bin/mail.mjs";

// Stalwart 1.2 fetches its optional web admin before listening, even in recovery. These tests use only
// the mail protocols. A loopback proxy on reserved port zero refuses HTTPS from this child immediately.
export const nativeMailTestEnv = {
  HTTPS_PROXY: "http://127.0.0.1:0", https_proxy: "http://127.0.0.1:0",
  NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
};

export function addMailTest(options) {
  return provision({ ...options, childEnv: nativeMailTestEnv });
}

export function startMailTest(data, env, launch) {
  return start(data, env, nativeMailTestEnv, launch);
}
