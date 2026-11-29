/** The ordinary service offers UDP first and TCP as a fallback. Historical private runs required UDP. */
export type RouteProfile = "strict-udp" | "service" | "udp-only";

interface OfferedCandidate { type: string; protocol: string; address?: string; ip?: string; port: number }
interface SelectedCandidate { candidateType?: string; protocol?: string; address?: string; port?: number }

export function candidatesFor<T extends OfferedCandidate>(candidates: T[], profile: RouteProfile): T[] {
  if (profile !== "udp-only") return candidates;
  const udp = candidates.filter(candidate => candidate.protocol === "udp");
  if (!udp.length) throw new Error("The media service offered no UDP candidate.");
  return udp;
}

/** Keep addresses in the browser. A working TCP pair qualifies only if this exact native endpoint offered it. */
export function selectedOffer(candidates: OfferedCandidate[], selected: SelectedCandidate | undefined, expectedAddress: string) {
  return Boolean(selected && selected.candidateType === "host" && selected.address === expectedAddress
    && (selected.protocol === "udp" || selected.protocol === "tcp")
    && candidates.some(candidate => candidate.type === "host" && candidate.protocol === selected.protocol
      && (candidate.address || candidate.ip) === expectedAddress && candidate.port === selected.port));
}

export function permittedProtocol(profile: RouteProfile, protocol: string | undefined) {
  return protocol === "udp" || (profile === "service" && protocol === "tcp");
}
