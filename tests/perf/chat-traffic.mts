// RT1. Keep the original admitted prefix for historical comparisons. Other
// profiles use scheduled slots so a slow server cannot postpone a hot room.
export const profiles = ["legacy", "challenge", "office", "busy", "heavy", "peak", "hot-room"] as const;
export type Traffic = typeof profiles[number];
type Kind = "pair" | "team" | "dept" | "company";

export function trafficProfile(value = "legacy"): Traffic {
  for (const profile of profiles) if (profile === value) return profile;
  throw new Error("Unknown CHAT_COMPANY_PROFILE " + value);
}

const intervals = { office: 60, busy: 12, heavy: 5, peak: 1 };

export function traffic(profile: Traffic, rate: number, index: number) {
  const bucket = (index * 37 + 99) % 100;
  const exhaustive = profile === "legacy" || profile === "challenge";
  const company = exhaustive ? bucket === 99 : profile === "hot-room" || index % (rate * intervals[profile]) === 0;
  const office = profile === "office";
  const kind: Kind = company ? "company" : bucket >= (office ? 98 : 90) ? "dept" : bucket >= (office ? 90 : 60) ? "team" : "pair";
  // A group id derived from index % 100 alone pins the same nine departments
  // forever. Rotate the whole population independently of the traffic mix.
  const block = Math.floor(index / 100);
  const number = profile === "legacy" ? index * 7919 : index * 7919 + block * 17;
  // A reader list is a click. Keep summary checks separate from the expensive
  // name pages. Use a different period from either the traffic or room cycle.
  const openList = exhaustive || (index * 71) % 101 === 0;
  return { kind, number, openList };
}

export function plannedTraffic(profile: Traffic, rate: number, offered: number, people: number, department: number) {
  const posts = { pair: 0, team: 0, dept: 0, company: 0 };
  const departments = new Set<number>();
  for (let i = 0; i < offered; i++) {
    const { kind, number } = traffic(profile, rate, i);
    posts[kind]++;
    if (kind === "dept") departments.add(number % (people / department * 5));
  }
  const deliveries = posts.pair * 2 + posts.team * 10 + posts.dept * department + posts.company * people;
  return { posts, departments: departments.size, deliveries };
}
