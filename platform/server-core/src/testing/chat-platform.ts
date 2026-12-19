import assert from "node:assert/strict";
import { test } from "node:test";
import { platformIgnoreReasons, platformSendFailures, type ChatPlatformConnector, type PlatformAnswer, type PlatformCredentials, type PlatformDelivery, type PlatformKeyStep, type PlatformRequest, type PlatformResponse, type PlatformSupport } from "@open-workspace/core/chat-platform";
import { captureOutput } from "./output.ts";

export interface ChatPlatformFixture {
  connector: ChatPlatformConnector;
  /** A value for every credential the connector declares, and for nothing else. */
  credentials: PlatformCredentials;
  now: number;
  mention: PlatformDelivery;
  /** Where a one-to-one conversation has a different address format from a room. */
  directConversation?: string;
  retry: PlatformDelivery;
  otherMention: PlatformDelivery;
  ignored: PlatformDelivery;
  wrongSignature: PlatformDelivery;
  old: { delivery: PlatformDelivery; signedAt: number };
  /** For a connector with `signatureId`: `mention`'s signature written in the other ways its encoding allows, under
   * another body. Each must fail `verify` or give the signature's own id, or a signature taken once replays. */
  respelled?: PlatformDelivery[];
  identity?: { response: PlatformResponse; botUserId: string };
  privateRecipient?(request: Extract<PlatformRequest, { kind: "request" }>): string;
  success: { response: PlatformResponse; message: string };
  refusal: PlatformResponse;
  stateText(body: string): string;
  /** Read only native link elements, in display order. */
  renderedLinks?(body: string): NonNullable<PlatformAnswer["links"]>;
  /** For a connector with `authorize`: the platform's answer that issues a bearer for the fixture's credentials. */
  issued?: { response: PlatformResponse; bearer: string; expiresIn: number };
  /** For a platform whose answer to an edit names no message: that answer, read together with the edit's request. */
  edited?: PlatformResponse;
  /** For a connector with `signingKeys`: the platform's answers to the addresses it names, in order. */
  published?: PlatformResponse[];
  /** The mention with its body changed in what the platform's signature binds. By default a byte is appended to
   * the body, which a signature over the whole body refuses; Bot Framework's token binds the service address, not
   * the body, so its connector names a body whose service address was changed. */
  altered?: PlatformDelivery;
  /** For a connector with `membership`: the platform's answer for a member of the conversation, and for someone who is not. */
  membership?: { member: PlatformResponse; stranger: PlatformResponse };
  /** For a private reply that carries `pending`: the platform's answer to the first request. */
  created?: PlatformResponse;
}

/** Each connector supplies its own signed examples. The caller owns the durable claim on a delivery id (AGP-AT-09). */
export function chatPlatformContract(name: string, make: () => ChatPlatformFixture) {
  test(`${name}: signatures, retry identity, unsupported requests and secret handling (AGP-AT-09)`, (t) => {
    const { connector, credentials, now, mention, directConversation, retry, otherMention, ignored, wrongSignature, old, respelled, identity, privateRecipient, success, refusal, stateText, renderedLinks, issued, edited, published, altered, membership, created } = make();
    const declared = connector.credentials;
    const secrets = declared.filter(field => field.secret).map(field => credentials[field.id]);
    // A connector that encrypts is read as its caller reads it: verified, then opened with the same credentials.
    const opened = (delivery: PlatformDelivery) => {
      const plain = connector.open ? connector.open(delivery, credentials) : delivery;
      if (!plain) throw new Error("The valid fixtures must open with their credentials.");
      return plain;
    };
    const without = (ids: readonly string[]) => Object.fromEntries(Object.entries(credentials).filter(([id]) => !ids.includes(id)));
    // What a call may name: the credentials that are no secret, as the caller hands them to `identify`.
    const named = without(declared.filter(field => field.secret).map(field => field.id));
    // What the signature binds, changed: by default a byte appended to the body.
    const changed = altered ?? { ...mention, rawBody: mention.rawBody + " " };
    const shown = { state: "running", text: 'Processing "Quarterly report"' } as const;
    const links = [{ text: "*Budget* <@someone> & <!channel>", url: "https://workspace.example.test/d/budget" },
      { text: "Schedule", url: "https://workspace.example.test/d/schedule" }];
    const { value, stdout, stderr } = captureOutput(t, () => {
      // A platform that publishes its keys is read as its caller reads it: each address the connector names, in turn.
      const answers: PlatformResponse[] = [];
      const steps: PlatformKeyStep[] = [];
      let keys: string | undefined;
      while (connector.signingKeys && keys === undefined && steps.length <= (published?.length ?? 0)) {
        const step = connector.signingKeys(answers);
        steps.push(step);
        if ("keys" in step) keys = step.keys;
        else if ("read" in step && published && answers.length < published.length) answers.push(published[answers.length]);
        else break;
      }
      const verified = [
        connector.verify(mention, credentials, now, keys), connector.verify(wrongSignature, credentials, now, keys),
        connector.verify(old.delivery, credentials, now, keys), connector.verify(old.delivery, credentials, old.signedAt, keys),
        connector.verify(changed, credentials, now, keys),
        // An installation whose credentials were not entered yet verifies nothing.
        connector.verify(mention, {}, now, keys),
      ];
      const deliveries = [mention, mention, retry, otherMention].map(opened).map(delivery => ({
        id: connector.deliveryId(delivery), event: connector.read(delivery),
      }));
      const first = deliveries[0].event;
      if (first.kind !== "mention") throw new Error("The valid fixture must read as a mention.");
      const reply = { conversation: first.mention.conversation, text: "Answer" };
      const secondSpeaker = { ...first.mention.speaker, user: first.mention.speaker.user + "2" };
      const operations: Record<keyof PlatformSupport, PlatformRequest> = {
        identify: connector.identify(named),
        privateReplies: connector.private(reply, first.mention.speaker, shown.text),
        threads: connector.answer({ ...reply, thread: first.mention.thread ?? "thread" }),
        editAnswer: connector.answer(reply, success.message),
        states: connector.state(reply, shown),
        directMessages: connector.answer({ ...reply, conversation: directConversation ?? reply.conversation, directMessage: true }),
        files: connector.answer({ ...reply, files: ["file"] }),
        links: connector.answer({ ...reply, links }),
      };
      const exchange = connector.authorize?.(credentials);
      return {
        platform: connector.platform, supports: connector.supports, verified, deliveries, operations, ignored: connector.read(opened(ignored)),
        // The exchange request carries the credential by design, so only what can be said about it leaves this block.
        exchange: exchange && ("failed" in exchange ? exchange : {
          https: URL.parse(exchange.url)?.protocol === "https:",
          presented: Object.keys(exchange.headers).some(key => key.toLowerCase() === "authorization"),
        }),
        exchangeAt: exchange && !("failed" in exchange) ? URL.parse(exchange.url)?.origin : undefined,
        incomplete: connector.sendsWith.map(id => connector.authorize?.(without([id]))),
        issued: issued && connector.authorized?.(issued.response), notIssued: connector.authorized?.(refusal),
        unreadableIssue: connector.authorized?.({ status: 200, body: "{}" }),
        foreign: connector.open?.(wrongSignature, credentials),
        edit: edited && operations.editAnswer.kind === "request" ? connector.sent(edited, operations.editAnswer) : undefined,
        secondSpeaker, secondReply: connector.private(reply, secondSpeaker, shown.text),
        answer: connector.answer(reply), state: connector.state(reply, shown, success.message),
        invalidLinks: ["http://workspace.example.test/d/budget", "/relative", "mailto:budget@example.test"].map(url =>
          connector.answer({ ...reply, links: [links[0], { text: "Invalid", url }] })),
        success: connector.sent(success.response), refusal: connector.sent(refusal), malformed: connector.sent({ status: 200, body: "{}" }),
        identified: identity && operations.identify.kind === "request" ? connector.identified(identity.response, operations.identify) : undefined,
        identifyFailure: connector.identified(refusal, operations.identify.kind === "request" ? operations.identify : undefined),
        // Where the signature covers the time alone, a changed body verifies and is refused by the signature it carries.
        signatures: connector.signatureId && [mention, changed, otherMention].map(delivery => connector.signatureId!(delivery)),
        // Every valid delivery is for the fixture's one installation, so it names one organization.
        tenants: connector.tenant && [mention, retry, otherMention].map(opened).map(delivery => connector.tenant!(delivery)),
        spellings: connector.signatureId && respelled?.map(delivery => ({
          verified: connector.verify(delivery, credentials, now, keys), id: connector.signatureId!(delivery),
        })),
        manifest: connector.manifest({ appName: "Test app", installation: deliveries[0].event.kind === "mention" ? deliveries[0].event.mention.installation : undefined,
          requestUrl: "https://example.test/events" }),
        membershipRequest: connector.membership?.(first.mention), ownConversation: connector.ownConversation?.(first.mention), memberAnswers: membership && connector.member &&
          [connector.member(membership.member, first.mention), connector.member(membership.stranger, first.mention), connector.member({ status: 200, body: "{}" }, first.mention),
            // An answer about someone else proves nothing about this speaker.
            connector.member(membership.member, { ...first.mention, speaker: { ...first.mention.speaker, user: first.mention.speaker.user + "2" } })],
        followed: created && operations.privateReplies.kind === "request" && operations.privateReplies.pending !== undefined
          ? connector.next?.(created, operations.privateReplies) : undefined,
        steps, unkeyed: connector.signingKeys ? connector.verify(mention, credentials, now) : undefined,
        unusableKeys: connector.signingKeys?.([{ status: 200, body: "{}" }]),
        bot: connector.bot?.(credentials), noBot: connector.bot?.({}),
        // Before its id is known an installation's configuration is written without the address.
        unaddressed: connector.installationFrom === undefined ? undefined : connector.manifest({ appName: "Test app" }),
      };
    });

    // Assert on booleans so that even a failing connector cannot print the secret in an assertion diff.
    const leaked = [stdout, stderr, JSON.stringify(value)].some(text => secrets.some(secret => text.includes(secret)));
    assert.ok(!leaked, "a connector wrote or returned a secret credential");
    // The declaration is what the caller keeps and asks an administrator for, so it has to be exact.
    assert.ok(declared.length > 0);
    for (const field of declared) {
      assert.ok(field.id.trim() === field.id && field.id.length > 0);
      assert.equal(typeof field.secret, "boolean");
    }
    const ids = declared.map(field => field.id);
    assert.equal(new Set(ids).size, ids.length, "a credential is declared twice");
    assert.deepEqual(Object.keys(credentials).sort(), [...ids].sort(), "the fixture gives exactly the declared credentials");
    assert.ok(secrets.every(secret => secret.length > 0));
    assert.ok(connector.sendsWith.length > 0 && connector.sendsWith.every(id => ids.includes(id)), "requests are sent with declared credentials");
    assert.equal(new Set(connector.sendsWith).size, connector.sendsWith.length);
    assert.ok(connector.sendsWith.some(id => declared.find(field => field.id === id)?.secret), "a bearer rests on a secret");
    if (!connector.authorize) assert.equal(connector.sendsWith.length, 1, "without an exchange one credential is the bearer");
    if (connector.installationFrom !== undefined) {
      const from = declared.find(field => field.id === connector.installationFrom);
      assert.ok(from, "the installation id is taken from a declared credential");
      assert.equal(from.secret, false, "an installation id is part of an address, so it is no secret");
      // What a delivery names as its installation is that credential, so the address and the claim agree.
      for (const { event } of value.deliveries) assert.equal(event.kind === "mention" && event.mention.installation, credentials[from.id]);
      assert.equal(typeof value.unaddressed, "object");
    }
    if (connector.signatureId) {
      const [signed, changedId, other] = value.signatures!;
      assert.ok(signed, "a verified delivery has a signature to take");
      assert.equal(changedId, signed, "a changed body is refused as a second delivery under the signature it carries");
      assert.notEqual(other, signed, "two deliveries have two signatures");
      assert.ok(value.spellings?.length, "a connector that takes signatures supplies other spellings of one");
      for (const spelling of value.spellings) {
        assert.ok(!spelling.verified || spelling.id === signed, "another spelling of a signature taken verifies as a signature not taken yet");
      }
      assert.deepEqual(value.verified.filter((_, index) => index !== 4), [true, false, false, true, false]);
    } else assert.deepEqual(value.verified, [true, false, false, true, false, false]);
    if (value.tenants) {
      assert.ok(value.tenants[0], "a delivery names the organization its installation is pinned to");
      assert.ok(value.tenants.every(tenant => tenant === value.tenants![0]), "one installation's deliveries name one organization");
    }
    if (connector.signingKeys) {
      assert.ok(published, "a connector that reads published keys supplies the platform's answers");
      const reads = value.steps.filter(step => "read" in step);
      assert.equal(reads.length, published.length, "each answer was asked for");
      for (const step of reads) assert.equal("read" in step && URL.parse(step.read)?.protocol, "https:");
      const last = value.steps.at(-1);
      assert.ok(last && "keys" in last && last.keepFor > 0, "the answers give keys to keep");
      assert.equal(value.unkeyed, false, "without its keys a connector verifies nothing");
      assert.ok(value.unusableKeys && "failed" in value.unusableKeys, "an answer that is not the platform's gives no keys");
    }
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
    assert.equal(typeof connector.speakerSigned, "boolean", "a connector says whether its speaker comes signed with the message");
    if (connector.speakerSigned === false) {
      // A speaker the message does not prove is at least checked to be in the conversation before anything is handed over.
      assert.ok(connector.membership && connector.member && membership, "a connector whose speaker is unsigned checks membership");
      // The fixture's mention is in a conversation of several people, so the platform is asked.
      assert.equal(value.membershipRequest?.kind, "request", "a conversation of several people is asked about");
      assert.notEqual(value.ownConversation, true, "a conversation of several people is nobody's own");
      assert.deepEqual(value.memberAnswers?.slice(0, 2), [true, false]);
      assert.ok(value.memberAnswers && value.memberAnswers[2] !== true, "an answer that is not the platform's proves no membership");
      assert.ok(value.memberAnswers && value.memberAnswers[3] !== true, "an answer about another person proves no membership");
    }
    if (value.operations.privateReplies.kind === "request" && value.operations.privateReplies.pending !== undefined) {
      assert.ok(connector.next && created, "a request with a follow-up is followed with the platform's answer");
      assert.ok(value.followed && "kind" in value.followed && value.followed.kind === "request" && value.followed.authorization === "bearer");
    }
    if (connector.exchangeOrigin !== undefined) assert.equal(value.exchangeAt, connector.exchangeOrigin, "the exchange goes where the connector says");
    if (connector.origins) {
      // A request that carries the bearer goes only where the connector says.
      for (const request of [value.answer, value.state, value.membershipRequest, value.followed, ...Object.values(value.operations)]) {
        if (!request || !("kind" in request) || request.kind !== "request") continue;
        assert.ok(connector.origins.includes(new URL(request.url).origin), request.url);
      }
    }
    if (connector.bot) {
      // The bot follows from a credential, so there is no lookup to send, and the credentials are proved by their exchange.
      assert.ok(connector.authorize, "a bot named from its credentials is still proved by exchanging them");
      assert.ok(value.bot && value.bot.trim() === value.bot);
      assert.equal(value.noBot, undefined);
      assert.deepEqual(value.operations.identify, { kind: "unsupported", feature: "identify" });
    }
    for (const key of Object.keys(value.operations) as (keyof PlatformSupport)[]) {
      assert.equal(typeof value.supports[key], "boolean", key);
      if (key === "identify" && connector.bot) continue;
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
    // The caller adds the bearer, in the query parameter or header the connector names, or in Authorization.
    const bearerHeaders = ["authorization", ...(connector.bearerHeader === undefined ? [] : [connector.bearerHeader.toLowerCase()])];
    if (connector.bearerHeader !== undefined) assert.match(connector.bearerHeader, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "the bearer's header is a header name");
    if (connector.bearerQueryParam !== undefined) assert.match(connector.bearerQueryParam, /^[A-Za-z0-9_.-]+$/, "the bearer's query parameter is a valid parameter name");
    for (const origin of [...connector.origins ?? [], ...connector.exchangeOrigin === undefined ? [] : [connector.exchangeOrigin]]) {
      assert.equal(URL.parse(origin)?.origin, origin, "an origin is written as a URL's origin");
    }
    for (const request of [value.answer, value.state, ...Object.values(value.operations)]) {
      if (request.kind !== "request") continue;
      assert.equal(request.authorization, "bearer");
      assert.ok(Object.keys(request.headers).every(key => !bearerHeaders.includes(key.toLowerCase())));
      if (connector.bearerQueryParam !== undefined) {
        assert.equal(new URL(request.url).searchParams.has(connector.bearerQueryParam), false, "a request must not carry the bearer query parameter");
      }
    }
    if (value.supports.identify && !connector.bot) {
      assert.ok(identity);
      assert.deepEqual(value.identified, { botUserId: identity.botUserId });
      assert.ok("failed" in value.identifyFailure && platformSendFailures.includes(value.identifyFailure.failed));
    }
    assert.equal(typeof connector.authorize, typeof connector.authorized, "a connector exchanges a credential with both members or neither");
    if (connector.authorize) {
      assert.ok(issued, "a connector that exchanges its credentials supplies the platform's answer");
      assert.deepEqual(value.exchange, { https: true, presented: false });
      for (const result of value.incomplete) assert.ok(result && "failed" in result && platformSendFailures.includes(result.failed));
      assert.deepEqual(value.issued, { bearer: issued.bearer, expiresIn: issued.expiresIn });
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
