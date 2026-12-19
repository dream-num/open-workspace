import { UndirectedGraph } from "graphology";
import circlepack from "graphology-layout/circlepack.js";

export interface Arm { category: string; x: number; y: number; count: number }
export interface BranchLayout { positions: Float32Array; arms: Arm[] }

// Space types evenly before giving additional arms to large groups. A single type still
// fans out around the project. The siblings are ordered stably so selection never moves them.
export function radialLayout(categories: string[]): BranchLayout {
  const byKind = new Map<string, number[]>();
  categories.forEach((category, index) => {
    const members = byKind.get(category) ?? [];
    members.push(index);
    byKind.set(category, members);
  });
  const types = Array.from(byKind, ([category, members]) => ({ category, members, arms: 1 }))
    .sort((a, b) => b.members.length - a.members.length || (a.category < b.category ? -1 : 1));
  const desired = Math.min(categories.length, Math.max(6, types.length));
  for (let i = types.length; i < desired; i++) {
    const largest = types.reduce((a, b) => a.members.length / a.arms >= b.members.length / b.arms ? a : b);
    largest.arms++;
  }
  const branches = types.flatMap(type => Array.from({ length: type.arms }, (_, i) => ({
    category: type.category, phase: i / type.arms, members: type.members.filter((_, j) => j % type.arms === i),
  }))).sort((a, b) => a.phase - b.phase);
  const positions = new Float32Array(categories.length * 3);
  const arms: Arm[] = [];
  const packs = new Map<number, { x: number; y: number }[]>();
  function pack(count: number) {
    const cached = packs.get(count);
    if (cached) return cached;
    const graph = new UndirectedGraph();
    for (let i = 0; i < count; i++) graph.addNode(String(i), { size: 1 });
    let seed = 61;
    const layout = circlepack(graph, { rng: () => (seed = seed * 16807 % 2147483647) / 2147483647, center: 0 });
    const points = Array.from({ length: count }, (_, i) => layout[String(i)]);
    const radius = Math.max(1, ...points.map(p => Math.hypot(p.x, p.y)));
    const scaled = points.map(p => ({ x: p.x / radius, y: p.y / radius }));
    packs.set(count, scaled);
    return scaled;
  }
  branches.forEach(({ category, members }, branch) => {
    const angle = (branch + 0.5) * (2 * Math.PI / branches.length);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const count = members.length;
    arms.push({ category, x: 0.35 * cos, y: 0.35 * sin, count });
    // A tip and mirrored side branches stay within their type's sector. Split
    // dense clusters into small packs to bound circle packing time.
    const levels = Math.min(4, Math.floor(Math.sqrt(count / 2)));
    const clusters = 2 * levels + 1;
    const step = 0.6 / Math.max(1, levels);
    const sector = Math.min(1, Math.tan(Math.PI / branches.length) / Math.tan(Math.PI / 6));
    for (let j = 0; j < count; j++) {
      const cluster = j % clusters;
      const level = Math.floor((cluster - 1) / 2);
      const side = cluster === 0 ? 0 : cluster % 2 ? 1 : -1;
      const depth = (level + 0.5) / Math.max(1, levels);
      const center = side === 0 ? (levels ? 1.13 : 0.78) : 0.46 + depth * 0.6;
      const offset = side * sector * (0.09 + depth * 0.23);
      const size = Math.ceil((count - cluster) / clusters);
      const rank = Math.floor(j / clusters);
      const cells = Math.ceil(size / 48);
      const cell = Math.floor(rank / 48);
      const p = pack(Math.min(size - cell * 48, 48))[rank % 48];
      const turn = (branch + cluster + cell) * 2.39996;
      const dx = p.x * Math.cos(turn) - p.y * Math.sin(turn);
      const dy = p.y * Math.cos(turn) + p.x * Math.sin(turn);
      const r = Math.min(0.13, step * 0.45);
      const distance = 2 * (cell + 0.5 + 0.47 * dy) / cells - 1;
      const along = center + r * dx + Math.abs(side) * distance * 0.085;
      const across = offset + sector * (side || 1) * distance * (side ? 0.085 + depth * 0.13 : 0.14);
      const k = members[j] * 3;
      positions[k] = along * cos - across * sin;
      positions[k + 1] = along * sin + across * cos;
      positions[k + 2] = branch;
    }
  });
  return { positions, arms };
}
