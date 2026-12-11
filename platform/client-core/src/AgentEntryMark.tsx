import artwork from "./agent-entry.svg";
import type { AppMarkProps } from "./apps";

/** Shared entry mark for agent tools and account settings. An individual agent has its own avatar. */
export function AgentEntryMark({ size }: AppMarkProps) {
  return <img src={artwork} width={size} height={size} alt=""/>;
}
