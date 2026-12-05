import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/**
 * WeCom's admin console takes no manifest file for a self-built app, so this returns the exact configuration
 * an administrator enters in work.weixin.qq.com and maps each issued credential to its console label (AGP-091).
 */
export function wecomManifest({ appName, requestUrl }: PlatformManifestOptions) {
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The WeCom callback address must be HTTPS and contain no credentials or fragment.");
  }
  return {
    console: "https://work.weixin.qq.com/wework_admin/frame#apps",
    app: { type: "self_built", name: appName, visibility: "required" },
    callback: {
      mode: "encrypted_xml",
      ...(requestUrl === undefined ? {} : { url: requestUrl }),
      token: "required",
      encoding_aes_key: "required",
      verification: "GET echostr",
    },
    trusted_ip: "Configure the workspace server's egress IP in the WeCom app's Enterprise Trusted IP list.",
    credentials: {
      corpId: "CorpID (My Company)",
      agentId: "AgentId",
      secret: "Secret",
      token: "Token (Receive Messages API)",
      encodingAesKey: "EncodingAESKey (Receive Messages API)",
    },
  };
}
