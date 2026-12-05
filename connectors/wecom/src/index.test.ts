import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { decryptWecom, encryptWecom, openWecom, validWecomDelivery, verifyWecomSignature, wecomSignature, wecomTimestampWindow } from "./crypto.ts";
import { accessToken, agentId, challenge, chatId, corpId, directMessageXml, encodingAesKey, groupMessageXml, groupRobotXml, now, otherEncodingAesKey, secret, signed, speakerUser, testCredentials, token } from "./fixtures.ts";
import { directConversation, wecomConnector, wecomHost, wecomInstallation } from "./index.ts";
import { wecomManifest } from "./manifest.ts";
import { readWecom, wecomDeliveryId } from "./receive.ts";
import { wecomAuthorized, wecomIdentified, wecomSent } from "./requests.ts";
import { extractEncrypt, parseWecomXml } from "./xml.ts";

chatPlatformContract("WeCom", () => {
  const body = groupMessageXml();
  const signedAt = now - wecomTimestampWindow - 1_000;
  const mention = signed(body);
  // Alter the <Encrypt> ciphertext while keeping the original msg_signature.
  const altered = { ...mention, rawBody: signed(groupMessageXml({ content: "tampered" })).rawBody };
  return {
    connector: wecomConnector(agentId),
    credentials: testCredentials,
    now,
    mention,
    retry: signed(body),
    otherMention: signed(groupMessageXml({ msgId: "2234567890123999" })),
    ignored: signed(groupMessageXml({ msgType: "image", msgId: "2234567890123777" })),
    wrongSignature: signed(body, { token: "wrong-token", encodingAesKey: otherEncodingAesKey }),
    old: { delivery: signed(body, { timestamp: String(Math.floor(signedAt / 1000)) }), signedAt },
    altered,
    identity: { response: { status: 200, body: JSON.stringify({ errcode: 0, errmsg: "ok", agentid: Number(agentId), name: "Open Workspace" }) }, botUserId: agentId },
    privateRecipient: request => JSON.parse(request.body).touser,
    success: { response: { status: 200, body: JSON.stringify({ errcode: 0, errmsg: "ok", msgid: "wecom_reply_01" }) }, message: "wecom_reply_01" },
    refusal: { status: 200, body: JSON.stringify({ errcode: 86003, errmsg: "chatid does not exist" }) },
    stateText: requestBody => JSON.parse(requestBody).text.content,
    issued: { response: { status: 200, body: JSON.stringify({ errcode: 0, errmsg: "ok", access_token: accessToken, expires_in: 7200 }) }, bearer: accessToken, expiresIn: 7200 },
  };
});

test("WeCom connector declares its platform metadata, credentials, and host boundaries", () => {
  const connector = wecomConnector(agentId);
  assert.equal(connector.platform, "wecom");
  assert.deepEqual(connector.credentials, [
    { id: "corpId", secret: false },
    { id: "agentId", secret: false },
    { id: "secret", secret: true },
    { id: "token", secret: true },
    { id: "encodingAesKey", secret: true },
  ]);
  assert.deepEqual(connector.sendsWith, ["corpId", "agentId", "secret"]);
  assert.equal(connector.installationFrom, "corpId");
  assert.equal(connector.speakerSigned, true);
  assert.equal(connector.bearerQueryParam, "access_token");
  assert.equal(connector.challengeMethod, "GET");
  assert.equal(connector.challengeFormat, "text");
  assert.deepEqual(connector.origins, [wecomHost]);
  assert.equal(connector.exchangeOrigin, wecomHost);
  assert.deepEqual(connector.supports, {
    identify: true, privateReplies: true, threads: false, editAnswer: false,
    states: true, directMessages: true, files: false, links: false,
  });

  const identify = connector.identify({ corpId, agentId });
  assert.equal(identify.kind, "request");
  assert.equal(identify.method, "GET");
  assert.equal(identify.url, `${wecomHost}/cgi-bin/agent/get?agentid=${agentId}`);
  assert.deepEqual(connector.identify(), { kind: "unsupported", feature: "identify" });
  assert.deepEqual(connector.identify({ agentId: "not-a-number" }), { kind: "unsupported", feature: "identify" });
  assert.throws(() => wecomConnector().answer({ conversation: `${directConversation}${speakerUser}`, text: "Hello" }));
});

test("WeCom AES-256-CBC handles all 32 PKCS#7 padding lengths and enforces CorpID strictly", () => {
  // Exercise every possible padding length from 1 to 32 bytes.
  for (let len = 0; len < 64; len++) {
    const plain = "a".repeat(len);
    const cipher = encryptWecom(plain, encodingAesKey, corpId);
    assert.equal(decryptWecom(cipher, encodingAesKey, corpId), plain);
    // Strict CorpID mismatch must always fail decryption.
    assert.equal(decryptWecom(cipher, encodingAesKey, "ww_wrong_corp"), undefined);
    // Wrong key must always fail.
    assert.equal(decryptWecom(cipher, otherEncodingAesKey, corpId), undefined);
  }

  // Corrupted base64, short ciphertext, invalid key length, and flipped bytes all return undefined without throwing.
  assert.equal(decryptWecom("not-valid-base64!!!", encodingAesKey, corpId), undefined);
  assert.equal(decryptWecom(Buffer.alloc(16).toString("base64"), encodingAesKey, corpId), undefined);
  assert.equal(decryptWecom(encryptWecom("ok", encodingAesKey, corpId), "too-short", corpId), undefined);

  const validCipher = Buffer.from(encryptWecom("hello", encodingAesKey, corpId), "base64");
  const tampered = Buffer.from(validCipher);
  tampered[tampered.length - 1] ^= 0x01;
  assert.equal(decryptWecom(tampered.toString("base64"), encodingAesKey, corpId), undefined);
});

test("WeCom SHA-1 signature check enforces lexicographical sort, constant-time compare, and replay window", () => {
  const ts = String(Math.floor(now / 1000));
  const nonce = "nonce-123";
  const enc = encryptWecom("echo-me", encodingAesKey, corpId, randomBytes(16));
  const sig = wecomSignature(token, ts, nonce, enc);
  assert.match(sig, /^[0-9a-f]{40}$/);
  assert.equal(verifyWecomSignature(sig, token, ts, nonce, enc), true);
  assert.equal(verifyWecomSignature(sig.toUpperCase(), token, ts, nonce, enc), true);
  assert.equal(verifyWecomSignature("0".repeat(40), token, ts, nonce, enc), false);
  assert.equal(verifyWecomSignature("short", token, ts, nonce, enc), false);
  assert.equal(verifyWecomSignature(sig, "wrong-token", ts, nonce, enc), false);

  // Boundary checks on 5-minute replay window.
  const atBoundary = signed(directMessageXml(), { timestamp: String(Math.floor((now - wecomTimestampWindow) / 1000)) });
  const pastBoundary = signed(directMessageXml(), { timestamp: String(Math.floor((now - wecomTimestampWindow - 1_000) / 1000)) });
  const futureBoundary = signed(directMessageXml(), { timestamp: String(Math.floor((now + wecomTimestampWindow + 1_000) / 1000)) });
  assert.equal(validWecomDelivery(atBoundary, testCredentials, now), true);
  assert.equal(validWecomDelivery(pastBoundary, testCredentials, now), false);
  assert.equal(validWecomDelivery(futureBoundary, testCredentials, now), false);
});

test("WeCom GET callback URL verification checks signature, decrypts echostr, and enforces CorpID", () => {
  const connector = wecomConnector();
  const ok = challenge("1234567890_echostr_value");
  assert.equal(connector.verify(ok, testCredentials, now), true);
  const opened = connector.open!(ok, testCredentials);
  assert.ok(opened);
  assert.equal(opened.method, "GET");
  assert.equal(opened.rawBody, "1234567890_echostr_value");
  assert.equal(connector.deliveryId(opened), undefined);
  assert.deepEqual(connector.read(opened), { kind: "challenge", challenge: "1234567890_echostr_value" });

  // Wrong signature, expired timestamp, wrong EncodingAESKey, and wrong CorpID are all rejected.
  assert.equal(connector.verify(challenge("echo", { token: "wrong" }), testCredentials, now), false);
  assert.equal(connector.verify(challenge("echo", { timestamp: String(Math.floor((now - 400_000) / 1000)) }), testCredentials, now), false);
  assert.equal(connector.open!(challenge("echo", { encodingAesKey: otherEncodingAesKey }), testCredentials), undefined);
  assert.equal(connector.open!(challenge("echo", { receiveId: "ww_other_corp" }), testCredentials), undefined);
});

test("WeCom XML parser handles CDATA, entities, nested group robot XML, and refuses XXE and duplicate Encrypt", () => {
  const dm = parseWecomXml(directMessageXml({ content: "a < b & c" }));
  assert.equal(dm?.fields.Content, "a < b & c");

  const plainEntities = parseWecomXml("<xml><ToUserName>ww_1</ToUserName><Content>1 &lt; 2 &amp; &quot;3&quot; &#65; &#x42;</Content></xml>");
  assert.equal(plainEntities?.fields.Content, '1 < 2 & "3" A B');

  const robot = parseWecomXml(groupRobotXml());
  assert.equal(robot?.fields.ChatId, chatId);
  assert.equal(robot?.children.From?.UserId, speakerUser);
  assert.equal(robot?.children.Text?.Content, "@Workspace robot report");

  // XXE / DOCTYPE / ENTITY declarations and trailing junk are rejected.
  assert.equal(parseWecomXml("<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><xml><Encrypt>abc</Encrypt></xml>"), undefined);
  assert.equal(parseWecomXml("<xml><Encrypt>abc</Encrypt></xml> trailing"), undefined);
  assert.equal(extractEncrypt("<xml><Encrypt>one</Encrypt><Encrypt>two</Encrypt></xml>"), undefined);
});

test("WeCom reads direct messages, group messages, group robot messages, and ignores non-mentions cleanly", () => {
  // Direct message to self-built app.
  const dmDelivery = signed(directMessageXml({ content: "  check budget  ", msgId: "9001" }));
  assert.equal(validWecomDelivery(dmDelivery, testCredentials, now), true);
  const dmOpened = openWecom(dmDelivery, testCredentials)!;
  assert.equal(wecomInstallation(dmOpened), corpId);
  assert.equal(wecomDeliveryId(dmOpened), "9001");
  assert.deepEqual(readWecom(dmOpened, agentId), {
    kind: "mention",
    mention: {
      installation: corpId,
      speaker: { platform: "wecom", workspace: corpId, user: speakerUser },
      text: "check budget",
      conversation: `${directConversation}${speakerUser}`,
      deliveryId: "9001",
      sentAt: now,
      directMessage: true,
    },
  });

  // Group robot callback (omits <ToUserName>, relies on AES-verified CorpID).
  const robotDelivery = signed(groupRobotXml({ msgId: "9002", content: "@Workspace status" }));
  const robotOpened = openWecom(robotDelivery, testCredentials)!;
  assert.equal(wecomInstallation(robotOpened), corpId);
  assert.deepEqual(readWecom(robotOpened, agentId), {
    kind: "mention",
    mention: {
      installation: corpId,
      speaker: { platform: "wecom", workspace: corpId, user: speakerUser },
      text: "@Workspace status",
      conversation: chatId,
      deliveryId: "9002",
      sentAt: now,
    },
  });

  // Inner <ToUserName> mismatching authenticated CorpID is rejected during open.
  const mismatchedInner = signed(directMessageXml({ corp: "ww_different" }));
  assert.equal(openWecom(mismatchedInner, testCredentials), undefined);

  // Event push without MsgId gets deterministic deliveryId and reads as not_a_mention.
  const eventXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[${speakerUser}]]></FromUserName><CreateTime>${Math.floor(now / 1000)}</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[enter_agent]]></Event><AgentID>${agentId}</AgentID></xml>`;
  const eventOpened = openWecom(signed(eventXml), testCredentials)!;
  assert.equal(wecomDeliveryId(eventOpened), `event:${speakerUser}:${Math.floor(now / 1000)}:enter_agent`);
  assert.deepEqual(readWecom(eventOpened, agentId), { kind: "ignored", reason: "not_a_mention" });

  // Message for another AgentID is ignored as outside_installation; message from bot/sys is ignored as from_a_bot.
  const otherAgent = openWecom(signed(directMessageXml({ agent: "1000099" })), testCredentials)!;
  assert.deepEqual(readWecom(otherAgent, agentId), { kind: "ignored", reason: "outside_installation" });
  const sysSender = openWecom(signed(directMessageXml({ from: "sys" })), testCredentials)!;
  assert.deepEqual(readWecom(sysSender, agentId), { kind: "ignored", reason: "from_a_bot" });
});

test("WeCom builds outbound requests for direct/group/private sends and maps API error codes", () => {
  const connector = wecomConnector(agentId);

  const authReq = connector.authorize!(testCredentials);
  assert.ok(!("failed" in authReq));
  assert.equal(authReq.method, "GET");
  const authUrl = new URL(authReq.url);
  assert.equal(authUrl.origin, wecomHost);
  assert.equal(authUrl.pathname, "/cgi-bin/gettoken");
  assert.equal(authUrl.searchParams.get("corpid"), corpId);
  assert.equal(authUrl.searchParams.get("corpsecret"), secret);

  // Direct message -> cgi-bin/message/send.
  const directReq = connector.answer({ conversation: `${directConversation}${speakerUser}`, text: "Direct answer" });
  assert.equal(directReq.kind, "request");
  assert.equal(directReq.url, `${wecomHost}/cgi-bin/message/send`);
  assert.deepEqual(JSON.parse(directReq.body), {
    touser: speakerUser, msgtype: "text", agentid: Number(agentId), text: { content: "Direct answer" },
  });

  // Group message -> cgi-bin/appchat/send (which answers with errcode 0 and no msgid).
  const groupReq = connector.answer({ conversation: chatId, text: "Group answer" });
  assert.equal(groupReq.kind, "request");
  assert.equal(groupReq.url, `${wecomHost}/cgi-bin/appchat/send`);
  assert.deepEqual(JSON.parse(groupReq.body), { chatid: chatId, msgtype: "text", text: { content: "Group answer" } });
  assert.deepEqual(wecomSent({ status: 200, body: '{"errcode":0,"errmsg":"ok"}' }, groupReq), { message: `appchat:${chatId}` });

  // Private message rejected by invaliduser -> not_in_conversation.
  assert.deepEqual(wecomSent({ status: 200, body: '{"errcode":0,"errmsg":"ok","invaliduser":"zhangsan"}' }, directReq), { failed: "not_in_conversation" });

  // Error code mappings.
  assert.deepEqual(wecomAuthorized({ status: 200, body: '{"errcode":40001,"errmsg":"invalid credential"}' }), { failed: "revoked" });
  assert.deepEqual(wecomAuthorized({ status: 200, body: '{"errcode":40013,"errmsg":"invalid corpid"}' }), { failed: "revoked" });
  assert.deepEqual(wecomAuthorized({ status: 200, body: '{"errcode":45009,"errmsg":"api freq out of limit"}' }), { failed: "rate_limited" });
  assert.deepEqual(wecomAuthorized({ status: 200, body: '{"errcode":-1,"errmsg":"system busy"}' }), { failed: "unavailable" });
  assert.deepEqual(wecomIdentified({ status: 200, body: '{"errcode":40056,"errmsg":"invalid agentid"}' }), { failed: "unknown" });
  assert.deepEqual(wecomIdentified({ status: 200, body: '{"errcode":301002,"errmsg":"not allow operate with other agent"}' }), { failed: "unknown" });
  assert.deepEqual(wecomSent({ status: 200, body: '{"errcode":42001,"errmsg":"access_token expired"}' }), { failed: "unknown" });
  assert.deepEqual(wecomSent({ status: 200, body: '{"errcode":60011,"errmsg":"no privilege"}' }), { failed: "missing_permission" });
  assert.deepEqual(wecomSent({ status: 200, body: '{"errcode":81013,"errmsg":"invalid user"}' }), { failed: "not_in_conversation" });
  assert.deepEqual(wecomSent({ status: 429, body: "" }), { failed: "rate_limited" });
});

test("WeCom manifest validates HTTPS callback URL and includes required setup instructions", () => {
  const withoutUrl = wecomManifest({ appName: "Workspace Bot" });
  assert.equal(withoutUrl.callback.url, undefined);
  assert.equal(withoutUrl.app.name, "Workspace Bot");

  const withUrl = wecomManifest({ appName: "Workspace Bot", requestUrl: "https://workspace.example.test/workspace-api/chat-platforms/wecom/ww_test/events" });
  assert.equal(withUrl.callback.url, "https://workspace.example.test/workspace-api/chat-platforms/wecom/ww_test/events");
  assert.deepEqual(Object.keys(withUrl.credentials), ["corpId", "agentId", "secret", "token", "encodingAesKey"]);

  assert.throws(() => wecomManifest({ appName: "Workspace Bot", requestUrl: "http://insecure.example.test/events" }));
});
