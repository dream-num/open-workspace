import { addMailTest as provision, startMailTest as start } from "./bin/mail.mjs";
export { discoverMailBinary, TEST_DOMAIN, waitForNativeMailTest } from "./bin/mail.mjs";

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
