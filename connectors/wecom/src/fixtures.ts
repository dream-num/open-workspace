import { randomBytes } from "node:crypto";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { encryptWecom, wecomSignature } from "./crypto.ts";

export const corpId = "ww_test_corp_01";
export const agentId = "1000002";
export const secret = "test-wecom-app-secret";
export const token = "test-wecom-callback-token";
// 43-character Base64 EncodingAESKey (32 bytes = 256-bit AES key).
export const encodingAesKey = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
export const otherEncodingAesKey = "ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210abcdefg";
export const accessToken = "test-wecom-access-token";
export const speakerUser = "zhangsan";
export const secondSpeakerUser = "lisi";
export const chatId = "wr_test_group_chat";
export const now = 1_800_000_000_000;

export const testCredentials = { corpId, agentId, secret, token, encodingAesKey };

export function directMessageXml(overrides: Partial<{ corp: string; from: string; createTime: string; msgType: string; content: string; msgId: string; agent: string }> = {}): string {
  const {
    corp = corpId,
    from = speakerUser,
    createTime = String(Math.floor(now / 1000)),
    msgType = "text",
    content = "summarize the plan",
    msgId = "1234567890123456",
    agent = agentId,
  } = overrides;
  return `<xml><ToUserName><![CDATA[${corp}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName><CreateTime>${createTime}</CreateTime><MsgType><![CDATA[${msgType}]]></MsgType><Content><![CDATA[${content}]]></Content><MsgId>${msgId}</MsgId><AgentID>${agent}</AgentID></xml>`;
}

export function groupMessageXml(overrides: Partial<{ corp: string; from: string; createTime: string; msgType: string; content: string; msgId: string; agent: string; chat: string }> = {}): string {
  const {
    corp = corpId,
    from = speakerUser,
    createTime = String(Math.floor(now / 1000)),
    msgType = "text",
    content = "@Workspace summarize the plan",
    msgId = "2234567890123456",
    agent = agentId,
    chat = chatId,
  } = overrides;
  return `<xml><ToUserName><![CDATA[${corp}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName><CreateTime>${createTime}</CreateTime><MsgType><![CDATA[${msgType}]]></MsgType><Content><![CDATA[${content}]]></Content><MsgId>${msgId}</MsgId><AgentID>${agent}</AgentID><ChatId><![CDATA[${chat}]]></ChatId></xml>`;
}

export function groupRobotXml(overrides: Partial<{ from: string; createTime: string; msgType: string; content: string; msgId: string; chat: string; chatType: string }> = {}): string {
  const {
    from = speakerUser,
    createTime = String(Math.floor(now / 1000)),
    msgType = "text",
    content = "@Workspace robot report",
    msgId = "3234567890123456",
    chat = chatId,
    chatType = "group",
  } = overrides;
  return `<xml><ChatId><![CDATA[${chat}]]></ChatId><ChatType><![CDATA[${chatType}]]></ChatType><From><UserId><![CDATA[${from}]]></UserId></From><CreateTime>${createTime}</CreateTime><MsgType><![CDATA[${msgType}]]></MsgType><Text><Content><![CDATA[${content}]]></Content></Text><MsgId><![CDATA[${msgId}]]></MsgId></xml>`;
}

/** Builds a signed and encrypted WeCom `POST` XML callback delivery. */
export function signed(
  plainXml: string,
  options: Partial<{ timestamp: string; nonce: string; token: string; encodingAesKey: string; receiveId: string; outerCorpId: string; agent: string }> = {},
): PlatformDelivery {
  const ts = options.timestamp ?? String(Math.floor(now / 1000));
  const nonce = options.nonce ?? randomBytes(6).toString("hex");
  const tk = options.token ?? token;
  const key = options.encodingAesKey ?? encodingAesKey;
  const receive = options.receiveId ?? corpId;
  const outerCorp = options.outerCorpId ?? corpId;
  const agent = options.agent ?? agentId;
  const encrypted = encryptWecom(plainXml, key, receive);
  const sig = wecomSignature(tk, ts, nonce, encrypted);
  const rawBody = `<xml><ToUserName><![CDATA[${outerCorp}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt><AgentID><![CDATA[${agent}]]></AgentID></xml>`;
  return {
    method: "POST",
    headers: { "content-type": "application/xml" },
    query: { msg_signature: sig, timestamp: ts, nonce },
    rawBody,
  };
}

/** Builds a signed and encrypted WeCom `GET` URL verification delivery (`echostr`). */
export function challenge(
  echostrPlain: string,
  options: Partial<{ timestamp: string; nonce: string; token: string; encodingAesKey: string; receiveId: string }> = {},
): PlatformDelivery {
  const ts = options.timestamp ?? String(Math.floor(now / 1000));
  const nonce = options.nonce ?? randomBytes(6).toString("hex");
  const tk = options.token ?? token;
  const key = options.encodingAesKey ?? encodingAesKey;
  const receive = options.receiveId ?? corpId;
  const encrypted = encryptWecom(echostrPlain, key, receive);
  const sig = wecomSignature(tk, ts, nonce, encrypted);
  return {
    method: "GET",
    headers: {},
    query: { msg_signature: sig, timestamp: ts, nonce, echostr: encrypted },
    rawBody: "",
  };
}
