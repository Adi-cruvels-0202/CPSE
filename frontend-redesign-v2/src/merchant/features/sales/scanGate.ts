/**
 * Which codes in this frame are new. A code counts again only after it has been
 * out of sight for a while, so an item held still, a blurred frame, or a pack
 * with two codes never adds the same item twice. `seen` is updated.
 */
export const SAME_CODE_AGAIN_MS = 2000;

export function newCodes(seen: Map<string, number>, inFrame: string[], now: number): string[] {
  const fresh = [...new Set(inFrame)].filter(
    (code) => code && now - (seen.get(code) ?? -Infinity) >= SAME_CODE_AGAIN_MS,
  );
  for (const code of inFrame) seen.set(code, now);
  return fresh;
}
