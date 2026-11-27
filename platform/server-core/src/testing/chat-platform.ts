import assert from "node:assert/strict";
import { test } from "node:test";
import { platformIgnoreReasons, platformSendFailures, type ChatPlatformConnector, type PlatformAnswer, type PlatformDelivery, type PlatformRequest, type PlatformResponse, type PlatformSupport } from "@open-workspace/core/chat-platform";
import { captureOutput } from "./output.ts";

export interface ChatPlatformFixture {
  connector: ChatPlatformConnector;
  secret: string;
  now: number;
  mention: PlatformDelivery;
  retry: PlatformDelivery;
  otherMention: PlatformDelivery;
  ignored: PlatformDelivery;
  wrongSignature: PlatformDelivery;
  old: { delivery: PlatformDelivery; signedAt: number };
  identity?: { response: PlatformResponse; botUserId: string };
  privateRecipient?(request: Extract<PlatformRequest, { kind: "request" }>): string;
  success: { response: PlatformResponse; message: string };
  refusal: PlatformResponse;
  stateText(body: string): string;
  /** Read only native link elements, in display order. */
  renderedLinks?(body: string): NonNullable<PlatformAnswer["links"]>;
  /** For a connector with `authorize`: a credential in the platform's form, and the platform's answer that issues a bearer for it. */
  credential?: { value: string; issued: PlatformResponse; bearer: string; expiresIn: number };
  /** For a platform whose answer to an edit names no message: that answer, read together with the edit's request. */
  edited?: PlatformResponse;
}

/** Each connector supplies its own signed examples. The caller owns the durable claim on a delivery id (AGP-AT-09). */
export function chatPlatformContract(name: string, make: () => ChatPlatformFixture) {
  test(`${name}: signatures, retry identity, unsupported requests and secret handling (AGP-AT-09)`, (t) => {
    const { connector, secret, now, mention, retry, otherMention, ignored, wrongSignature, old, identity, privateRecipient, success, refusal, stateText, renderedLinks, credential, edited } = make();
    // A connector that encrypts is read as its caller reads it: verified, then opened with the same secret.
    const opened = (delivery: PlatformDelivery) => {
      const plain = connector.open ? connector.open(delivery, secret) : delivery;
      if (!plain) throw new Error("The valid fixtures must open with their secret.");
      return plain;
    };
    const shown = { state: "running", text: 'Processing "Quarterly report"' } as const;
    const links = [{ text: "*Budget* <@someone> & <!channel>", url: "https://workspace.example.test/d/budget" },
      { text: "Schedule", url: "https://workspace.example.test/d/schedule" }];
    const { value, stdout, stderr } = captureOutput(t, () => {
      const verified = [
        connector.verify(mention, secret, now), connector.verify(wrongSignature, secret, now),
        connector.verify(old.delivery, secret, now), connector.verify(old.delivery, secret, old.signedAt),
        connector.verify({ ...mention, rawBody: mention.rawBody + " " }, secret, now),
      ];
      const deliveries = [mention, mention, retry, otherMention].map(opened).map(delivery => ({
        id: connector.deliveryId(delivery), event: connector.read(delivery),
      }));
      const first = deliveries[0].event;
      if (first.kind !== "mention") throw new Error("The valid fixture must read as a mention.");
      const reply = { conversation: first.mention.conversation, text: "Answer" };
      const secondSpeaker = { ...first.mention.speaker, user: first.mention.speaker.user + "2" };
      const operations: Record<keyof PlatformSupport, PlatformRequest> = {
        identify: connector.identify(),
        privateReplies: connector.private(reply, first.mention.speaker, shown.text),
        threads: connector.answer({ ...reply, thread: first.mention.thread ?? "thread" }),
        editAnswer: connector.answer(reply, success.message),
        states: connector.state(reply, shown),
        directMessages: connector.answer({ ...reply, directMessage: true }),
        files: connector.answer({ ...reply, files: ["file"] }),
        links: connector.answer({ ...reply, links }),
      };
      const exchange = credential && connector.authorize?.(credential.value);
      return {
        platform: connector.platform, supports: connector.supports, verified, deliveries, operations, ignored: connector.read(opened(ignored)),
        // The exchange request carries the credential by design, so only what can be said about it leaves this block.
        exchange: exchange && ("failed" in exchange ? exchange : {
          https: URL.parse(exchange.url)?.protocol === "https:",
          presented: Object.keys(exchange.headers).some(key => key.toLowerCase() === "authorization"),
        }),
        malformedCredential: connector.authorize?.(""),
        issued: credential && connector.authorized?.(credential.issued), notIssued: connector.authorized?.(refusal),
        unreadableIssue: connector.authorized?.({ status: 200, body: "{}" }),
        foreign: connector.open?.(wrongSignature, secret),
        edit: edited && operations.editAnswer.kind === "request" ? connector.sent(edited, operations.editAnswer) : undefined,
        secondSpeaker, secondReply: connector.private(reply, secondSpeaker, shown.text),
        answer: connector.answer(reply), state: connector.state(reply, shown, success.message),
        invalidLinks: ["http://workspace.example.test/d/budget", "/relative", "mailto:budget@example.test"].map(url =>
          connector.answer({ ...reply, links: [links[0], { text: "Invalid", url }] })),
        success: connector.sent(success.response), refusal: connector.sent(refusal), malformed: connector.sent({ status: 200, body: "{}" }),
        identified: identity && connector.identified(identity.response), identifyFailure: connector.identified(refusal),
        manifest: connector.manifest({ appName: "Test app", requestUrl: "https://example.test/events" }),
      };
    });

    // Assert on booleans so that even a failing connector cannot print the secret in an assertion diff.
    assert.ok(!stdout.includes(secret) && !stderr.includes(secret), "a connector wrote the signing secret");
    assert.ok(!JSON.stringify(value).includes(secret), "a connector returned the signing secret");
    if (credential) {
      const leaked = [stdout, stderr, JSON.stringify(value)].some(text => text.includes(credential.value));
      assert.ok(!leaked, "a connector wrote or returned the bot credential");
    }
    assert.deepEqual(value.verified, [true, false, false, true, false]);
    const [first, repeated, retried, other] = value.deliveries;
    for (const { id, event } of value.deliveries) {
      assert.ok(id);
      assert.equal(event.kind, "mention");
      assert.ok(event.mention.installation);
      assert.equal(event.mention.deliveryId, id);
    }
    assert.equal(repeated.id, first.id);
    assert.equal(retried.id, first.id);
    assert.notEqual(other.id, first.id);
    assert.equal(value.ignored.kind, "ignored");
    assert.ok(platformIgnoreReasons.includes(value.ignored.reason));
    for (const supported of Object.values(value.supports)) assert.equal(typeof supported, "boolean");
    for (const key of Object.keys(value.operations) as (keyof PlatformSupport)[]) {
      assert.equal(typeof value.supports[key], "boolean", key);
      if (value.supports[key]) assert.equal(value.operations[key].kind, "request");
      else assert.deepEqual(value.operations[key], { kind: "unsupported", feature: key });
    }
    assert.equal(value.answer.kind, "request");
    for (const result of value.invalidLinks) assert.deepEqual(result, { kind: "unsupported", feature: "links" });
    if (value.supports.links) {
      assert.equal(value.operations.links.kind, "request");
      assert.ok(renderedLinks);
      assert.deepEqual(renderedLinks(value.operations.links.body), links);
    }
    if (value.supports.privateReplies) {
      assert.ok(privateRecipient);
      assert.equal(first.event.kind, "mention");
      assert.equal(value.operations.privateReplies.kind, "request");
      assert.equal(value.secondReply.kind, "request");
      assert.equal(privateRecipient(value.operations.privateReplies), first.event.mention.speaker.user);
      assert.equal(privateRecipient(value.secondReply), value.secondSpeaker.user);
    }
    if (value.supports.states) {
      assert.equal(value.operations.states.kind, "request");
      assert.equal(stateText(value.operations.states.body), shown.text);
      if (value.state.kind === "request") assert.equal(stateText(value.state.body), shown.text);
    }
    for (const request of [value.answer, value.state, ...Object.values(value.operations)]) {
      if (request.kind !== "request") continue;
      assert.equal(request.authorization, "bearer");
      assert.ok(Object.keys(request.headers).every(key => key.toLowerCase() !== "authorization"));
    }
    if (value.supports.identify) {
      assert.ok(identity);
      assert.deepEqual(value.identified, { botUserId: identity.botUserId });
      assert.ok("failed" in value.identifyFailure && platformSendFailures.includes(value.identifyFailure.failed));
    }
    assert.equal(typeof connector.authorize, typeof connector.authorized, "a connector exchanges a credential with both members or neither");
    if (connector.authorize) {
      assert.ok(credential, "a connector that exchanges its credential supplies one");
      assert.deepEqual(value.exchange, { https: true, presented: false });
      assert.ok(value.malformedCredential && "failed" in value.malformedCredential && platformSendFailures.includes(value.malformedCredential.failed));
      assert.deepEqual(value.issued, { bearer: credential.bearer, expiresIn: credential.expiresIn });
      assert.ok(value.notIssued && "failed" in value.notIssued && platformSendFailures.includes(value.notIssued.failed));
      assert.deepEqual(value.unreadableIssue, { failed: "unknown" });
    }
    if (connector.open) assert.equal(value.foreign, undefined, "a delivery sealed with another secret was opened");
    if (edited && value.supports.editAnswer) assert.deepEqual(value.edit, { message: success.message });
    assert.deepEqual(value.success, { message: success.message });
    assert.ok("failed" in value.refusal && platformSendFailures.includes(value.refusal.failed));
    assert.deepEqual(value.refusal, { failed: value.refusal.failed });
    assert.deepEqual(value.malformed, { failed: "unknown" });
  });
}
