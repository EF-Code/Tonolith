import { type Cell } from "@ton/core";

/** Count unique cells reachable from a data root, including the root itself. */
export function countDataCells(root: Cell): { readonly bits: number; readonly cells: number } {
  let bits = 0;
  const visited = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const cell = stack.pop()!;
    const hash = cell.hash().toString("hex");
    if (visited.has(hash)) continue;
    visited.add(hash);
    bits += cell.bits.length;
    stack.push(...cell.refs);
  }
  return { bits, cells: visited.size };
}
