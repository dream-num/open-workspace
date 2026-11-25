/** The one range of bytes a `Range` header asks for, as RFC 9110 reads it; `undefined` for the whole, as a player seeking asks. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
  const asked = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!asked || (!asked[1] && !asked[2])) return undefined;
  const [start, end] = asked[1]
    ? [Number(asked[1]), asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1]
    : [Math.max(0, size - Number(asked[2])), size - 1];
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}
