import type { KeptChatConnection, KeptChatEnd, KeptChatSession } from "@open-workspace/server-core/chat-platforms";
import { gatewayHost, gatewayVersion, intentValue, messageContentIntent } from "./api.ts";
import { guildsOf, sealDelivery, type DeliveryScope } from "./receive.ts";
import { applicationRequest, gatewayAnswer, gatewayRequest, memberRequest, membership, publicBot } from "./requests.ts";

/*
 * Discord's Gateway (docs.discord.com, "Gateway"), as one worker process holds it for one installation (BRG-061).
 * Hello names the heartbeat's interval; the first heartbeat waits a random part of it, each carries the last sequence
 * number received, and a heartbeat that was not acknowledged before the next is due means the connection is a zombie,
 * closed and resumed. A new session identifies with the bot token and the intents; a dropped one resumes at READY's
 * `resume_gateway_url` with its session id and the last sequence number the receiver took, and Discord replays what
 * came after it. Closing with 1000 or 1001 would end the session, so this side closes with 4000, and the session
 * stays resumable for the process that takes the connection over.
 *
 * The resume point handed on with each message is that message's own sequence number, written by the receiver in the
 * transaction that takes it: whichever process resumes replays from the last message taken. A message replayed twice
 * is taken once, by its id.
 */

interface Resume { session: string; url: string; seq: number | null; bot: string }

/** Discord's own hosts, the only ones the socket may open. */
const hosts = ["discord.gg"];
/** How long a person's membership of the installation's servers is taken as read. */
const memberMs = 10 * 60_000;

const ownClose = 4000;
/** How long this side waits for a closing handshake it asked for. */
const closingMs = 5_000;
/** After a refusal only the app's settings or a new token can mend, how long before trying again. */
const settleMs = 5 * 60_000;

function parse(resume: string | undefined): Resume | undefined {
  if (!resume) return undefined;
  try {
    const read = JSON.parse(resume) as Resume;
    return typeof read.session === "string" && typeof read.url === "string" && typeof read.bot === "string" && (read.seq === null || Number.isSafeInteger(read.seq)) ? read : undefined;
  } catch { return undefined; }
}

/** The Gateway's address with the API version and the encoding, as every connection to it names them. */
function withVersion(url: string) {
  const address = new URL(url);
  address.searchParams.set("v", gatewayVersion);
  address.searchParams.set("encoding", "json");
  return address.href;
}

/** Close codes that end a session or cannot be mended by connecting again ("Gateway Close Event Codes"). */
function closed(code: number): KeptChatEnd | undefined {
  // Authentication failed: the token is not this bot's any more.
  if (code === 4004) return { reason: "rejected", refused: true, resume: null };
  if (code === 4013 || code === 4014) return { reason: "intents", afterMs: settleMs, resume: null };
  if (code === 4010 || code === 4011 || code === 4012) return { reason: "rejected", afterMs: settleMs, resume: null };
  // Invalid seq, session timed out: a new session.
  if (code === 4007 || code === 4009) return { reason: "dropped", resume: null };
  if (code === 4008) return { reason: "rate_limited", afterMs: 60_000 };
  return undefined;
}

export const discordGateway: KeptChatConnection = {
  async hold(session) {
    const { credentials } = session;
    if (!credentials.botToken || !credentials.applicationId) return { reason: "rejected", afterMs: settleMs };
    const notes = await noted(session);
    const resume = parse(session.resume);
    // A resume address that is not Discord's starts a new session at once, at the address Discord names.
    if (resume && gatewayHost(resume.url)) return connect(session, resume.url, notes, resume);
    let answer;
    try { answer = gatewayAnswer(await session.send(gatewayRequest())); } catch { return { reason: "unreachable" }; }
    if ("failed" in answer) {
      if (answer.failed === "revoked") return { reason: "rejected", refused: true, resume: null };
      return answer.failed === "rate_limited" ? { reason: "rate_limited", afterMs: 60_000 } : { reason: "unreachable" };
    }
    // Identifying is limited per day: when none is left, wait until the limit resets.
    if (answer.remaining <= 0) return { reason: "session_limit", afterMs: Math.max(1_000, answer.resetAfter) };
    return connect(session, answer.url, notes);
  },
};

/** What Discord says of the application that an administrator should know: whether anyone may add its bot. */
async function noted(session: KeptChatSession) {
  try {
    const open = publicBot(await session.send(applicationRequest()));
    return open === undefined ? undefined : open ? ["public_bot"] : [];
  } catch { return undefined; }
}

function connect(session: KeptChatSession, url: string, notes: string[] | undefined, resumed?: Resume): Promise<KeptChatEnd> {
  const { credentials, signal } = session;
  const token = credentials.botToken, application = credentials.applicationId;
  const guilds = guildsOf(credentials);
  const members = new Map<string, { inside: boolean; until: number }>();
  if (!gatewayHost(url)) return Promise.resolve({ reason: "rejected", afterMs: settleMs, resume: null });
  return new Promise<KeptChatEnd>((resolve) => {
    let current: Resume | undefined = resumed;
    /** The last sequence number received, which heartbeats carry. */
    let received: number | null = resumed?.seq ?? null;
    /** The resume point of the last dispatch handled here: a message the receiver took, or anything else. */
    let handled: number | null = resumed?.seq ?? null;
    /** The resume point last written: a heartbeat's acknowledgement writes a newer one. */
    let saved: number | null = handled;
    let opened = false, hello = false, acknowledged = true, finished = false;
    let ending: KeptChatEnd | undefined;
    let beat: ReturnType<typeof setTimeout> | undefined;
    let closing: ReturnType<typeof setTimeout> | undefined;
    // Dispatches are handled one at a time, in their order, so that the resume point only moves forward.
    let queue: Promise<void> = Promise.resolve();
    const point = () => current && JSON.stringify({ ...current, seq: handled } satisfies Resume);

    /** Whether a direct message's author is a member of one of the installation's servers. */
    async function member(user: string) {
      const known = members.get(user);
      if (known && known.until > Date.now()) return known.inside;
      for (const guild of guilds) {
        let found: boolean | undefined;
        try { found = membership(await session.send(memberRequest(guild, user))); } catch { found = undefined; }
        if (found === true) {
          members.set(user, { inside: true, until: Date.now() + memberMs });
          return true;
        }
        // Not known now: not taken as a member, and not remembered.
        if (found === undefined) return false;
      }
      members.set(user, { inside: false, until: Date.now() + memberMs });
      return false;
    }

    const send = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
    const heartbeat = () => send(1, received);

    function end(result: KeptChatEnd, code = ownClose) {
      if (ending) return;
      ending = result;
      clearTimeout(beat);
      try { socket.close(code, "closing"); } catch { /* already closed */ }
      closing = setTimeout(() => finish(1006), closingMs);
    }

    function finish(code: number) {
      if (finished) return;
      finished = true;
      clearTimeout(beat);
      clearTimeout(closing);
      signal.removeEventListener("abort", abort);
      void queue.then(() => {
        const result = ending ?? closed(code) ??
          // A resume that could not even connect starts anew at the address Discord names, as its page says.
          (!hello && resumed ? { reason: "unreachable", resume: null } : { reason: opened ? "dropped" : "unreachable" });
        const keep = result.resume === undefined ? point() : result.resume;
        resolve({ ...result, ...(keep === undefined ? {} : { resume: keep }) });
      });
    }

    function schedule(ms: number) {
      clearTimeout(beat);
      beat = setTimeout(() => {
        // No acknowledgement since the last heartbeat: a zombie connection, closed and resumed.
        if (!acknowledged) return end({ reason: "dropped" });
        acknowledged = false;
        heartbeat();
        schedule(interval);
      }, ms);
    }
    let interval = 41_250;

    function dispatch(text: string, type: unknown, seq: number | null, data: Record<string, unknown> | null) {
      queue = queue.then(async () => {
        if (ending) return;
        if (type === "READY") {
          const app = (data?.application as { id?: unknown } | undefined)?.id;
          if (app !== application) return end({ reason: "another_application", afterMs: settleMs, resume: null }, 1000);
          const bot = (data?.user as { id?: unknown } | undefined)?.id;
          if (typeof data?.session_id !== "string" || typeof data.resume_gateway_url !== "string" || typeof bot !== "string") {
            return end({ reason: "rejected", afterMs: settleMs, resume: null });
          }
          current = { session: data.session_id, url: data.resume_gateway_url, seq, bot };
          handled = saved = seq;
          await session.connected(point()!, notes);
          return;
        }
        if (current && data && (type === "MESSAGE_CREATE" || session.privateChannelMessages && (type === "MESSAGE_UPDATE" || type === "MESSAGE_DELETE" || type === "MESSAGE_DELETE_BULK"))) {
          const author = data.author as { id?: unknown; bot?: unknown } | undefined;
          const direct = data.guild_id === undefined || data.guild_id === null;
          const mentioned = Array.isArray(data.mentions) && data.mentions.some(user => (user as { id?: unknown } | null)?.id === current!.bot);
          const namedGuild = guilds.includes(String(data.guild_id));
          const ordinary = session.privateChannelMessages && !direct && namedGuild && !data.webhook_id && author?.bot !== true &&
            (type !== "MESSAGE_UPDATE" || typeof data.edited_timestamp === "string");
          if (ordinary || type === "MESSAGE_CREATE" && (direct || mentioned) && author?.bot !== true && typeof author?.id === "string") {
            const scope: DeliveryScope = direct ? typeof author?.id === "string" && await member(author.id) ? "inside" : "unknown" : guilds.includes(String(data.guild_id)) ? "inside" : "outside";
            const next = JSON.stringify({ ...current, seq } satisfies Resume);
            if (type === "MESSAGE_DELETE_BULK" && Array.isArray(data.ids)) {
              const ids = data.ids.filter((id): id is string => typeof id === "string" && /^\d{1,20}$/.test(id));
              for (const [index, id] of ids.entries()) {
                const frame = JSON.stringify({ op: 0, t: "MESSAGE_DELETE", s: seq, d: { id, guild_id: data.guild_id, channel_id: data.channel_id } });
                // Crash recovery replays the batch until every deletion was committed.
                await session.deliver(sealDelivery(frame, credentials, session.now(), scope), index === ids.length - 1 ? next : point()!);
              }
            } else await session.deliver(sealDelivery(text, credentials, session.now(), scope), next);
            saved = seq;
          }
        }
        if (seq !== null) handled = seq;
        if (type === "RESUMED") {
          saved = handled;
          await session.connected(point()!, notes);
        }
      }).catch(() => {
        // The receiver did not take it: closed, and resumed from the last one it took, which replays this one.
        end({ reason: "dropped" });
      });
    }

    const socket = session.socket(withVersion(url), {
      open() { opened = true; },
      message(text) {
        let payload: { op?: unknown; d?: unknown; s?: unknown; t?: unknown };
        try { payload = JSON.parse(text) as typeof payload; } catch { return end({ reason: "dropped" }); }
        if (typeof payload.s === "number" && Number.isSafeInteger(payload.s)) received = payload.s;
        switch (payload.op) {
          case 10: {
            hello = true;
            const named = (payload.d as { heartbeat_interval?: unknown } | null)?.heartbeat_interval;
            if (typeof named === "number" && named > 0) interval = named;
            // The first heartbeat waits a random part of the interval.
            schedule(interval * Math.random());
            if (current) send(6, { token, session_id: current.session, seq: current.seq });
            else send(2, { token, intents: intentValue | (session.privateChannelMessages ? messageContentIntent : 0), properties: { os: process.platform, browser: "open-workspace", device: "open-workspace" } });
            return;
          }
          case 11:
            acknowledged = true;
            // What was passed over since the last write is remembered, so that a resume does not replay it all.
            if (current && handled !== saved) {
              queue = queue.then(async () => {
                if (ending || handled === saved) return;
                const at = handled;
                await session.progress(point()!);
                saved = at;
              }).catch(() => undefined);
            }
            return;
          case 1: heartbeat(); return;
          case 7: return end({ reason: "dropped" });
          case 9: {
            // Resumable or not, the next connection waits a moment; one that is not identifies anew.
            const wait = 1_000 + Math.floor(Math.random() * 4_000);
            return end(payload.d === true ? { reason: "dropped", afterMs: wait } : { reason: "dropped", afterMs: wait, resume: null });
          }
          case 0: return dispatch(text, payload.t, typeof payload.s === "number" ? payload.s : null, payload.d as Record<string, unknown> | null);
          default: return;
        }
      },
      close(code) { finish(code); },
    }, hosts);
    // No longer wanted (turned off, removed, other credentials): the session ends with it. Otherwise it is left for the
    // next holder to resume.
    function abort() {
      if (signal.reason === "unwanted") end({ reason: "dropped", resume: null }, 1000);
      else end({ reason: "dropped" });
    }
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
