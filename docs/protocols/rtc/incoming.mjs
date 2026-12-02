// Bind list to rtc.call.ringing on the phone's own session, and show/end to its native call UI.
export function incomingCalls({ workspace, list, show, end, ended = new Map(), now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const active = new Map();
  let timer, checking = false;
  function forget(id, until) {
    const invitation = active.get(id);
    if (invitation) { active.delete(id); end(id); }
    ended.set(id, Math.max(until ?? 0, now() + 60_000));
  }
  function plan() {
    cancel(timer);
    if (!active.size) return;
    const first = Math.min(...[...active.values()].map(call => call.expiresAt));
    timer = schedule(() => { expire(); plan(); void refresh(); }, Math.max(0, Math.min(2000, first - now())));
  }
  function expire() {
    for (const [id, call] of active) if (call.expiresAt <= now()) forget(id, call.expiresAt);
    for (const [id, until] of ended) if (until <= now()) ended.delete(id);
  }
  async function refresh() {
    expire();
    if (checking || !active.size) return;
    const before = [...active.values()];
    checking = true;
    try {
      const { invitations } = await list();
      const offered = new Set(invitations.filter(invite => invite.expiresAt > now()).map(invite => invite.call));
      for (const call of before) if (active.get(call.id) === call && !offered.has(call.id)) forget(call.id, call.expiresAt);
    } catch { /* A disconnected phone still stops at the original expiry. */ }
    finally { checking = false; }
  }
  return {
    // PushKit callers must report an incoming VoIP push promptly when iOS requires it, including an immediate end of an obsolete call.
    push(payload, mustReport = false) {
      if (payload?.v !== 1 || payload.workspace !== workspace || payload.kind !== "call" || !payload.call?.id) return;
      const call = payload.call;
      expire();
      if (call.state === "stopped") forget(call.id, call.expiresAt);
      else if (call.state === "ringing" && Number.isFinite(call.expiresAt)) {
        if (ended.has(call.id) || call.expiresAt <= now()) {
          if (mustReport) { show(call); end(call.id); }
        } else if (!active.has(call.id)) {
          active.set(call.id, call);
          show(call);
          void refresh();
        } else if (mustReport) show(call); // Use the same native UUID for a required repeated report.
      }
      plan();
    },
    // Call on an inbox/RTC live update, a restored connection, or returning to the foreground.
    refresh,
    stop(id) { forget(id, active.get(id)?.expiresAt); plan(); },
    close() { cancel(timer); for (const id of active.keys()) end(id); active.clear(); },
  };
}
