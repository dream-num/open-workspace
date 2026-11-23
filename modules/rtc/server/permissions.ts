import { actionsOf, callAllows, JOIN_GRANT_AUDIENCE, type CallAction, type JoinGrantClaims } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallAuthority, CallMembership, RtcPermissions } from "@open-workspace/server-core/call-permissions";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import { newGrantId, signGrant, verifyGrant } from "./grant.ts";

const forbidden = () => new WorkspaceError("forbidden", "This call does not allow that action.");
const inScope = (context: ExecutionContext, action: CallAction) =>
  context.actor.kind !== "system" && context.scopes.includes(action === "call.join" || action === "media.subscribe" ? "read" : "write");
const hidden = () => new WorkspaceError("not_found", "There is no such call or endpoint available to you.");

export function createRtcPermissions(configuration: ConfigurationService, uses: Pick<IdempotencyRepository, "claim">, now = Date.now): RtcPermissions {
  const allowed = (member: CallMembership, action: CallAction, publishes = true) => {
    if (action === "media.publishAudio" && (!publishes || member.stopped?.audio)) return false;
    if (action === "media.publishVideo" && (!publishes || member.stopped?.video)) return false;
    if (action === "media.publishScreen" && (!publishes || member.stopped?.screen)) return false;
    return callAllows(member.role, action, member.policy);
  };
  let source: CallAuthority | undefined;
  async function check(context: ExecutionContext, call: string, action: CallAction) {
    const member = await source?.membership(context.workspace, call, context.actor.id, context);
    if (!member || member.workspace !== context.workspace || member.call !== call || member.user !== context.actor.id || member.admission !== "admitted") throw hidden();
    if (!inScope(context, action) || !allowed(member, action)) throw forbidden();
    return member;
  }
  async function membership(context: ExecutionContext, call: string, endpoint: string) {
    const member = await check(context, call, "call.join");
    const binding = await source!.endpoint(context.workspace, call, endpoint);
    if (!binding?.active || binding.participant !== member.participant) throw hidden();
    return { member, publishes: binding.publishes !== false, connectionEpoch: binding.connectionEpoch };
  }
  async function settings() {
    const key = await configuration.secret("rtc.grantKey");
    if (!key || Buffer.byteLength(key) < 32) throw new WorkspaceError("not_configured", "Configure a join grant key of at least 32 bytes.");
    const lifetime = (await configuration.value<number>("rtc.joinGrantSeconds")) ?? 60;
    return { key, lifetime };
  }
  return {
    register(authority) {
      if (source) throw new Error("A call membership authority is already registered.");
      source = authority;
    },
    check,
    async issue(context, call, endpoint) {
      const { member, publishes, connectionEpoch } = await membership(context, call, endpoint);
      const { key, lifetime } = await settings();
      const iat = Math.floor(now() / 1000);
      return signGrant({ v: 1, aud: JOIN_GRANT_AUDIENCE, org: context.workspace, call, participant: member.participant,
        endpoint, sub: context.actor.id, actions: actionsOf(member.role, member.policy).filter(action => inScope(context, action) && allowed(member, action, publishes)), iat, exp: iat + lifetime, jti: newGrantId(),
        policy: member.policyRevision, epoch: member.mediaEpoch, ...(connectionEpoch !== undefined && { connectionEpoch }) }, key);
    },
    async consume(context, call, endpoint, grant): Promise<JoinGrantClaims> {
      const { key, lifetime } = await settings();
      const time = now();
      const claims = verifyGrant(grant, key, Math.floor(time / 1000), lifetime);
      if (claims.org !== context.workspace || claims.sub !== context.actor.id || claims.call !== call || claims.endpoint !== endpoint) throw forbidden();
      const { member, publishes, connectionEpoch } = await membership(context, call, endpoint);
      if (claims.participant !== member.participant || claims.policy !== member.policyRevision || claims.epoch !== member.mediaEpoch ||
          claims.connectionEpoch !== connectionEpoch ||
          !claims.actions.every(action => inScope(context, action) && allowed(member, action, publishes))) throw forbidden();
      // Independent API processes race on the same database uniqueness constraint, until the grant itself expires.
      const used = await uses.claim({ workspace: context.workspace, actor: "service:rtc:join-grants", key: claims.jti,
        capability: "rtc.grant.consume", fingerprint: claims.jti, createdAt: time, expiresAt: claims.exp * 1000 });
      if (used) throw forbidden();
      return claims;
    },
    async media(context, call, endpoint, objectId, action) {
      const { member } = await membership(context, call, endpoint);
      const object = await source!.mediaObject(context.workspace, call, objectId);
      if (!object || object.workspace !== context.workspace || object.call !== call || object.epoch !== member.mediaEpoch) throw hidden();
      if (action === "subscribe") {
        if (!callAllows(member.role, "media.subscribe", member.policy) || object.kind !== "producer" || !object.active) throw forbidden();
        const publisher = await source!.endpoint(context.workspace, call, object.endpoint);
        if (!publisher?.active || publisher.publishes === false) throw forbidden();
      } else if (action !== "close" || !context.scopes.includes("write") || object.endpoint !== endpoint) throw forbidden();
    },
  };
}
